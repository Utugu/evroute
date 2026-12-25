// EVRoute hesap çekirdeği: Android uygulamasındaki Kotlin kodunun (model/*.kt, trip/RouteBuilder, StationSource, Weather)
// JavaScript karşılığı. Ağ ve arayüzden bağımsızdır; test.html aynı Python/Kotlin beklenen değerleriyle sınar.
// Satır satır taşındı: aynı sabitler, aynı sıralama ve aynı kenar kuralları (ör. numpy searchsorted sol taraf).
(function () {
  "use strict";
  const EV = (window.EV = window.EV || {});
  const INF = Infinity;
  const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
  const sum = (a) => a.reduce((s, x) => s + x, 0);

  // ---------------------------------------------------------------- araç profili ve fizik modeli (EnergyModel.kt)
  const PRECOND_T = 15.0;

  function profile(p) {
    return Object.assign({ crr: 0.009, etaDrive: 0.9, etaRegen: 0.65, auxBaseKw: 0.4, auxHeatKw: 0.12, auxCoolKw: 0.05,
      dcMaxKw: 150, calibrated: false, precondKwhPerC: 0 }, p);
  }
  /** Hızlı şarj durağına giden bacakta LFP ön ısıtma enerjisi (kWh). */
  const precondKwh = (p, tAmb) => p.precondKwhPerC * Math.max(0, PRECOND_T - tAmb);

  const Physics = {
    G: 9.81,
    airDensity: (t) => 101325.0 / (287.05 * (t + 273.15)),
    auxPowerKw: (t, p) => p.auxBaseKw + p.auxHeatKw * Math.max(18 - t, 0) + p.auxCoolKw * Math.max(t - 24, 0),
    wheelToBattery: (kw, p) => (kw > 0 ? kw / p.etaDrive : kw * p.etaRegen),
    /** Sabit hızda tüketim (kWh/km): ileriye dönük tahmin için. */
    steadyRateKwhKm(p, vKmh, tAmb, grade = 0) {
      const v = Math.max(vKmh, 5.0) / 3.6;
      const f = 0.5 * Physics.airDensity(tAmb) * p.cd * p.areaM2 * v * v + p.massKg * Physics.G * (p.crr + grade);
      return (Physics.wheelToBattery((f * v) / 1000, p) + Physics.auxPowerKw(tAmb, p)) / (v * 3.6);
    },
  };

  /** Saniyelik hızdan enerji (7 sn ortalanmış yumuşatma, 4 sn geriden); yalnızca testte kullanılır. */
  class EnergyIntegrator {
    constructor(p) { this.p = p; this.speed = []; this.temp = []; this.grade = []; this.done = 0; this.energyKwh = 0; this.trace = []; }
    add(speedKmh, tAmb, grade = 0) {
      this.speed.push(speedKmh / 3.6); this.temp.push(tAmb); this.grade.push(grade);
      while (this.speed.length >= this.done + 5) this.step(this.done, this.speed.length);
    }
    finish() { while (this.done < this.speed.length) this.step(this.done, this.speed.length); }
    smooth(i, n) {
      const a = Math.max(0, i - 3), b = Math.min(n - 1, i + 3);
      let s = 0;
      for (let k = a; k <= b; k++) s += this.speed[k];
      return s / (b - a + 1);
    }
    step(i, n) {
      const p = this.p, v = this.smooth(i, n);
      let acc;
      if (n === 1) acc = 0;
      else if (i === 0) acc = this.smooth(1, n) - v;
      else if (i === n - 1) acc = v - this.smooth(n - 2, n);
      else acc = (this.smooth(i + 1, n) - this.smooth(i - 1, n)) / 2;
      acc = clamp(acc, -4, 4);
      const force = 0.5 * Physics.airDensity(this.temp[i]) * p.cd * p.areaM2 * v * v +
        (v > 0.3 ? p.massKg * Physics.G * p.crr : 0) + p.massKg * acc + p.massKg * Physics.G * this.grade[i];
      const pb = Physics.wheelToBattery((force * v) / 1000, p) + Physics.auxPowerKw(this.temp[i], p);
      this.energyKwh += pb / 3600;
      this.trace.push(this.energyKwh);
      this.done++;
    }
  }

  // ---------------------------------------------------------------- ileriye dönük tahmin (Forecast.kt)
  const FP = { STEP_KM: 0.1, FAST_LIMIT: 90, LEARN_WINDOW_KM: 50, ADAPT_KM: 10, R_RANGE: [0.3, 1.3], K_RANGE: [0.7, 2.0],
    MARGIN: 0.1, SOC_MARGIN: 2.0 };
  const DEFAULT_COEF = { rFast: 0.95, rSlow: 0.7, kFast: 1.05, kSlow: 1.3 };

  /** numpy.searchsorted(a, x, side="left") */
  function searchLeft(a, x) {
    let lo = 0, hi = a.length;
    while (lo < hi) { const m = (lo + hi) >>> 1; if (a[m] < x) lo = m + 1; else hi = m; }
    return lo;
  }
  /** numpy.interp */
  function interp(x, xp, fp) {
    if (x <= xp[0]) return fp[0];
    if (x >= xp[xp.length - 1]) return fp[fp.length - 1];
    let lo = 0, hi = xp.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >>> 1; if (xp[m] <= x) lo = m; else hi = m; }
    return ((fp[hi] - fp[lo]) / (xp[hi] - xp[lo])) * (x - xp[lo]) + fp[lo];
  }

  class Forecast {
    constructor(km, kwh) { this.km = km; this.kwh = kwh; }
    avgRate() { return Math.max(this.kwh[this.kwh.length - 1] / Math.max(this.km[this.km.length - 1] - this.km[0], 0.1), 0.05); }
    kwhTo(x) { return interp(x, this.km, this.kwh); }
    /** Harcanan enerjinin ilk kez e kWh'e ulaştığı km ("şimdiye kadarki en yüksek" eğrisi). */
    kmAt(e) {
      const top = new Array(this.kwh.length);
      let m = -INF;
      for (let i = 0; i < this.kwh.length; i++) { m = Math.max(m, this.kwh[i]); top[i] = m; }
      const last = top[top.length - 1];
      if (e > last) return this.km[this.km.length - 1] + (e - last) / this.avgRate();
      const i = searchLeft(top, e);
      if (i === 0) return this.km[0];
      const f = (e - this.kwh[i - 1]) / (this.kwh[i] - this.kwh[i - 1]);
      return this.km[i - 1] + f * (this.km[i] - this.km[i - 1]);
    }
  }

  /** Rota: her 100 m'nin km'si, limiti, eğimi; isteğe bağlı konum ve sıcaklık dizileri. */
  function routeProfile(km, limit, grade, lat = [], lon = []) {
    return { km, limit, grade, lat, lon, temp: [], lengthKm: km.length ? km[km.length - 1] + FP.STEP_KM : 0 };
  }

  const Forecaster = {
    learnCoef(dist, t, energy, route, tAmb, p, prior, windowKm = FP.LEARN_WINDOW_KM) {
      const step = FP.STEP_KM, kmNow = dist[dist.length - 1];
      const idx = [];
      for (let i = 0; i < route.km.length; i++) if (route.km[i] >= kmNow - windowKm && route.km[i] + step <= kmNow) idx.push(i);
      if (idx.length < 2) return prior;
      const edges = idx.map((i) => route.km[i]).concat(route.km[idx[idx.length - 1]] + step);
      const j = edges.map((e) => Math.min(searchLeft(dist, e), dist.length - 1));
      const dt = idx.map((_, k) => Math.max(t[j[k + 1]] - t[j[k]], 1));
      const de = idx.map((_, k) => energy[j[k + 1]] - energy[j[k]]);
      function learn(fast, r0, k0) {
        const sel = [];
        idx.forEach((ri, k) => { if ((route.limit[ri] >= FP.FAST_LIMIT) === fast) sel.push(k); });
        const w = Math.min(1, (sel.length * step) / FP.ADAPT_KM);
        if (w === 0) return [r0, k0];
        const r = clamp(sum(sel.map((k) => (step / route.limit[idx[k]]) * 3600)) / sum(sel.map((k) => dt[k])), ...FP.R_RANGE);
        let pos = 0, neg = 0;
        for (const k of sel) {
          const b = Physics.steadyRateKwhKm(p, r * route.limit[idx[k]], tAmb, route.grade[idx[k]]) * step;
          if (b > 0) pos += b; else if (b < 0) neg += b;
        }
        const kk = clamp((sum(sel.map((k) => de[k])) - neg) / Math.max(pos, 1e-6), ...FP.K_RANGE);
        return [w * r + (1 - w) * r0, w * kk + (1 - w) * k0];
      }
      const [rf, kf] = learn(true, prior.rFast, prior.kFast);
      const [rs, ks] = learn(false, prior.rSlow, prior.kSlow);
      return { rFast: rf, rSlow: rs, kFast: kf, kSlow: ks };
    },

    /** Kalan rotanın her 100 m'si: k × sabit hız tüketimi(r × limit, sıcaklık, eğim). */
    forecastRoute(route, kmNow, kmEnd, c, p, tAmb) {
      const step = FP.STEP_KM, km = [kmNow], kwh = [0];
      let acc = 0;
      const temps = route.temp && route.temp.length === route.km.length ? route.temp : null;
      let iNow = route.km.findIndex((x) => x + step > kmNow);
      if (iNow < 0) iNow = route.km.length - 1;
      const offset = temps ? tAmb - temps[iNow] : 0;
      for (let i = 0; i < route.km.length; i++) {
        if (route.km[i] + step <= kmNow) continue;
        const start = Math.max(route.km[i], kmNow), end = Math.min(route.km[i] + step, kmEnd);
        if (end - start <= 1e-6) continue;
        const fast = route.limit[i] >= FP.FAST_LIMIT;
        const v = (fast ? c.rFast : c.rSlow) * route.limit[i];
        const ti = temps ? temps[i] + offset : tAmb;
        const base = Physics.steadyRateKwhKm(p, v, ti, route.grade[i]);
        const rate = base > 0 ? (fast ? c.kFast : c.kSlow) * base : base;
        acc += rate * (end - start);
        km.push(end); kwh.push(acc);
      }
      if (km.length === 1) { const end = Math.max(kmEnd, kmNow + 0.1); return new Forecast([kmNow, end], [0, 0.2 * (end - kmNow)]); }
      return new Forecast(km, kwh);
    },

    /** Şarjın eşiğe inmesine kalan yol (km): [beklenen, kötümser]. */
    thresholdsAhead(socNow, threshold, fc, capacityKwh) {
      const kmNow = fc.km[0];
      const usable = (Math.max(socNow - threshold, 0) / 100) * capacityKwh;
      const usableP = ((Math.max(socNow - FP.SOC_MARGIN - threshold, 0) / 100) * capacityKwh) / (1 + FP.MARGIN);
      return [fc.kmAt(usable) - kmNow, fc.kmAt(usableP) - kmNow];
    },
  };

  // ---------------------------------------------------------------- istasyon, fiyat (Stations.kt)
  const W = "[\\p{L}\\p{N}_]";   // Python re / Kotlin UNICODE_CHARACTER_CLASS'taki \w
  const wordRe = (inner, flags = "u") => new RegExp(`(?<!${W})${inner}(?!${W})`, flags);
  const reQuote = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const Geo = {
    haversineKm(lat1, lon1, lat2, lon2) {
      const r = Math.PI / 180;
      const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
      return 2 * 6371.0 * Math.asin(Math.sqrt(a));
    },
    interp,
  };

  /** Tırnaklı alanları destekleyen basit CSV okuyucu (# ile başlayan satırlar yorum). */
  const Csv = {
    split(line) {
      const out = []; let sb = "", q = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (q && c === '"' && line[i + 1] === '"') { sb += '"'; i++; }
        else if (c === '"') q = !q;
        else if (c === "," && !q) { out.push(sb); sb = ""; }
        else sb += c;
      }
      out.push(sb);
      return out;
    },
    parse(text) {
      const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#"));
      const head = Csv.split(lines[0]);
      return lines.slice(1).map((l) => { const v = Csv.split(l); const o = {}; head.forEach((h, i) => (o[h] = v[i] ?? "")); return o; });
    },
  };

  const num = (s) => (s === undefined || s === null || String(s).trim() === "" || isNaN(Number(s)) ? null : Number(s));

  const Pricing = {
    CHARGE_EFF: 0.92, STOP_OVERHEAD_MIN: 5.0, DETOUR_SPEED_KMH: 50.0, UNKNOWN_DC_KW: 50.0,
    CURVE_SOC: [0, 10, 30, 50, 70, 80, 90, 100], CURVE_FRAC: [0.7, 1.0, 0.85, 0.62, 0.45, 0.35, 0.2, 0.08],
    /** Küçük harf, Türkçe karakterler sadeleştirilmiş (eşarj = esarj). */
    norm: (s) => s.toLowerCase().replace(/ı/g, "i").normalize("NFKD").replace(/\p{M}/gu, ""),
    parseTable(csv) {
      return Csv.parse(csv).map((r) => {
        const aliases = r.eslesme.split("|").map(Pricing.norm);
        return { isletmeci: r.isletmeci, aliases, dc: num(r.dc_tl_kwh), hpc: num(r.hpc_tl_kwh), hpcEsikKw: num(r.hpc_esik_kw),
          defaultDc: r.varsayilan_dc === "1", typicalDcKw: num(r.tipik_dc_kw) ?? 50, ac: num(r.ac_tl_kwh),
          patterns: aliases.map((a) => wordRe(reQuote(a))), kaynak: r.kaynak, tarih: r.kaynak_tarihi };
      });
    },
    match(s, ops) {
      const text = Pricing.norm(s.operator + " " + s.name);
      return ops.find((op) => op.patterns.some((re) => re.test(text))) || null;
    },
    median(xs) { const v = xs.slice().sort((a, b) => a - b), n = v.length; return n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2; },
    /** İşletmeci ve DC fiyatı; Trugo/Tesla gibi tüm istasyonları hızlı ağlarda soket etiketi eksikse hızlı sayılır. */
    applyOperatorDefaults(stations, ops) {
      const medianDc = Pricing.median(ops.map((o) => o.dc).filter((x) => x !== null));
      return stations.map((s0) => {
        const op = Pricing.match(s0, ops);
        let s = Object.assign({}, s0, { isletmeci: op ? op.isletmeci : "" });
        if (op && op.defaultDc && !s.dc) s = Object.assign(s, { dc: true, maxKw: op.typicalDcKw });
        let price;
        if (!op || op.dc === null) price = medianDc;
        else if (op.hpc !== null && op.hpcEsikKw !== null && s.maxKw >= op.hpcEsikKw) price = op.hpc;
        else price = op.dc;
        s.price = price;
        return s;
      });
    },
    chargePowerKw: (soc, vehicleKw, stationKw) => Math.min(interp(soc, Pricing.CURVE_SOC, Pricing.CURVE_FRAC) * vehicleKw, stationKw),
    /** %0'dan her tamsayı SoC'ye kadar şarj süresi (dk), yarım puanlık adımlarla. */
    cumulativeMinutes(capacityKwh, vehicleKw, stationKw) {
      const t = new Array(201).fill(0);
      for (let k = 0; k < 200; k++) {
        const s = k * 0.5 + 0.25;
        t[k + 1] = t[k] + ((capacityKwh * 0.005) / Pricing.chargePowerKw(s, vehicleKw, stationKw)) * 60;
      }
      return Array.from({ length: 101 }, (_, i) => t[2 * i]);
    },
    billedKwh: (cap, from, to) => (cap * Math.max(to - from, 0)) / 100 / Pricing.CHARGE_EFF,
  };

  /** Evde şarj: EPDK mesken tarifeleri, vergiler dahil = (enerji × 1,05 + dağıtım) × 1,10. */
  const HomeCharging = {
    CHARGE_EFF: 0.88, BTV: 0.05, KDV: 0.1, DEST_MIN: 10.0, TARGET: 80.0,
    parse(csv) {
      return Csv.parse(csv).map((r) => {
        const tlKwh = ((Number(r.enerji_kr_kwh) * (1 + HomeCharging.BTV) + Number(r.dagitim_kr_kwh)) * (1 + HomeCharging.KDV)) / 100;
        return { id: r.tarife, name: r.ad, tlKwh, batteryTlKwh: tlKwh / HomeCharging.CHARGE_EFF };
      });
    },
    fillCostTl: (cap, arriveSoc, t) => ((cap * Math.max(HomeCharging.TARGET - arriveSoc, 0)) / 100 / HomeCharging.CHARGE_EFF) * t.tlKwh,
  };

  /** Rota emisyonu (src/emisyon.py, Emissions.kt): Şener (2026) katsayıları, enerji modelin o rota için bulduğu değer. */
  const Emissions = {
    MAX_PROVINCE_KM: 150.0,
    parse(factorCsv, provinceCsv) {
      return { f: Object.fromEntries(Csv.parse(factorCsv).map((r) => [r.anahtar, Number(r.deger)])),
        prov: Csv.parse(provinceCsv).map((r) => ({ bolge: r.bolge, lat: Number(r.lat), lon: Number(r.lon) })) };
    },
    /** En yakın il merkezinin bölgesi (yaklaşık); Türkiye'den uzaksa "". */
    regionOf(lat, lon, d) {
      let best = INF, b = "";
      for (const p of d.prov) { const km = Geo.haversineKm(lat, lon, p.lat, p.lon); if (km < best) { best = km; b = p.bolge; } }
      return best <= Emissions.MAX_PROVINCE_KM ? b : "";
    },
    /** Geçilen bölgelerin ortalama katsayısı; rotanın bir kısmı Türkiye dışındaysa null. */
    regionalFactor(lat, lon, d) {
      let s = 0;
      for (let i = 0; i < lat.length; i++) { const b = Emissions.regionOf(lat[i], lon[i], d); if (!b) return null; s += d.f["sebeke_" + b]; }
      return lat.length ? s / lat.length : null;
    },
    route(batteryKwh, km, f, regional = null) {
      const grid = batteryKwh / Pricing.CHARGE_EFF, fuel = (k) => (km / 100) * f[k] * f.benzin, share = (k) => (km * f[k]) / f.omur;
      const kg = grid * f.sebeke_ulusal, petrol = fuel("benzinli_tuketim"), hybrid = fuel("hibrit_tuketim");
      return { gridKwh: grid, kg, gKm: km > 0 ? (1000 * kg) / km : 0, kgRegional: regional == null ? null : grid * regional, petrol, hybrid,
        kgLife: kg + share("uretim_elektrikli"), petrolLife: petrol + share("uretim_benzinli"), hybridLife: hybrid + share("uretim_hibrit") };
    },
  };

  function nearestIdx(s, lat, lon) {
    let j = 0, best = INF;
    for (let i = 0; i < lat.length; i++) { const d = Geo.haversineKm(s.lat, s.lon, lat[i], lon[i]); if (d < best) { best = d; j = i; } }
    return j;
  }

  const StationFilter = {
    /** Her istasyonu rotanın en yakın noktasına izdüşürür; koridor dışındakiler elenir. */
    project(st, lat, lon, km, corridorKm) {
      const out = [];
      for (const s of st) {
        const j = nearestIdx(s, lat, lon);
        const off = Geo.haversineKm(s.lat, s.lon, lat[j], lon[j]);
        if (off <= corridorKm) out.push(Object.assign({}, s, { routeKm: km[j], offKm: off }));
      }
      return out;
    },
    YON: wordRe(`(${W}+) yonu`),
    SIDE: new RegExp(`(?<!${W})(kuzey|guney|dogu|bati)(?!${W})(?! marmara)`, "u"),
    SIDES: { kuzey: [0, 1], guney: [0, -1], dogu: [1, 0], bati: [-1, 0] },
    /** Adına göre otoyolun karşı yönündeki tesis mi? ("<başlangıç şehri> Yönü" ya da sağdan trafikte yanlış yan). */
    opposite(s, lat, lon, originNames) {
      const text = Pricing.norm(s.name);
      const y = StationFilter.YON.exec(text);
      if (y) return originNames.has(y[1]);
      const side = StationFilter.SIDE.exec(text);
      if (!side) return false;
      const j = nearestIdx(s, lat, lon);
      const a = Math.max(j - 3, 0), b = Math.min(j + 3, lat.length - 1);
      const e = (lon[b] - lon[a]) * Math.cos((lat[j] * Math.PI) / 180), north = lat[b] - lat[a];
      const h = Math.max(Math.hypot(north, e), 1e-9);
      const [sx, sy] = StationFilter.SIDES[side[1]];
      return (north / h) * sx + (-e / h) * sy < -0.5;
    },
  };

  // ---------------------------------------------------------------- ham istasyon kayıtları (StationSource.kt)
  const DC_SOCKETS = ["type2_combo", "chademo", "tesla_supercharger", "ccs"];
  const Sources = {
    SAME_SITE_KM: 0.15,
    maxKw(tags) {
      let kw = 0;
      for (const k of Object.keys(tags)) {
        if (!(k.endsWith(":output") || k === "maxpower" || k === "charging_station:output")) continue;
        for (const m of String(tags[k]).matchAll(/(\d+(?:\.\d+)?)\s*(kW|kw|KW|W)?/g)) {
          let x = Number(m[1]); const unit = m[2] || "";
          if (unit === "W" || (unit === "" && x > 1000)) x /= 1000;
          if (x <= 1000) kw = Math.max(kw, x);
        }
      }
      return kw;
    },
    isCarStation(t) {
      if (["private", "no"].includes(t.access || "") || t.motorcar === "no") return false;
      return !(t.bicycle === "yes" && !("motorcar" in t));
    },
    /** Ham OSM (Overpass) kayıtlarından istasyonlar. */
    parseOsm(elements) {
      const out = [];
      for (const e of elements) {
        const t = e.tags || {};
        if (!Sources.isCarStation(t)) continue;
        const lat = "lat" in e ? e.lat : e.center.lat, lon = "lat" in e ? e.lon : e.center.lon;
        const kw = Sources.maxKw(t);
        const dc = kw >= 50 || Object.keys(t).some((k) => k.startsWith("socket:") && !["0", "no"].includes(t[k]) && DC_SOCKETS.some((d) => k.includes(d)));
        const op = "operator" in t ? t.operator : "network" in t ? t.network : t.brand || "";
        const cap = String(t.capacity ?? "").trim();
        const plugs = cap && /^\d{1,2}$/.test(cap) && Number(cap) >= 1 && Number(cap) <= 99 ? Number(cap) : NaN;
        out.push({ id: `${e.type}/${e.id}`, lat, lon, name: t.name || "", operator: op, maxKw: kw, dc, routeKm: 0, offKm: 0,
          isletmeci: "", price: null, plugs, tags: t });
      }
      return out;
    },
    /** Ham Open Charge Map kayıtlarından istasyonlar; çalışmayan ve özel istasyonlar elenir. */
    parseOcm(rows) {
      const out = [];
      const txt = (o, k) => (o && o[k] !== null && o[k] !== undefined ? String(o[k]) : "");
      for (const r of rows) {
        const status = r.StatusType || {}, usage = r.UsageType || {};
        const usageTitle = "Title" in usage && usage.Title === null ? "none" : txt(usage, "Title");
        if (status.IsOperational === false || usageTitle.toLowerCase().includes("private")) continue;
        const a = r.AddressInfo, conns = r.Connections || [];
        let kw = 0, dcConn = false;
        const isDcType = (c) => txt(c.CurrentType, "Title").includes("DC") || ["CCS", "CHAdeMO", "Tesla"].some((x) => txt(c.ConnectionType, "Title").includes(x));
        for (const c of conns) {
          if (c.PowerKW !== null && c.PowerKW !== undefined) kw = Math.max(kw, Number(c.PowerKW) || 0);
          if (isDcType(c)) dcConn = true;
        }
        const dc = kw >= 50 || dcConn;
        let plugs = 0;
        for (const c of conns) {
          const p = c.PowerKW === null || c.PowerKW === undefined ? 0 : Number(c.PowerKW) || 0;
          const isDc = p >= 50 || isDcType(c);
          if (!dc || isDc) { const q = c.Quantity === null || c.Quantity === undefined ? 0 : Number(c.Quantity) || 0; plugs += q === 0 ? 1 : q; }
        }
        const pts = r.NumberOfPoints ? Number(r.NumberOfPoints) || 0 : 0;
        out.push({ id: `ocm/${r.ID}`, lat: a.Latitude, lon: a.Longitude, name: txt(a, "Title"), operator: txt(r.OperatorInfo, "Title"),
          maxKw: kw, dc, routeKm: 0, offKm: 0, isletmeci: "", price: null, plugs: plugs > 0 ? plugs : pts > 0 ? pts : NaN,
          address: [txt(a, "AddressLine1"), txt(a, "Town")].filter(Boolean).join(", ") });
      }
      return out;
    },
    /** OCM esas; OSM'den yalnızca 150 m içinde aynı türde OCM kaydı olmayanlar eklenir. */
    merge(ocm, osm) {
      return ocm.concat(osm.filter((s) => {
        const same = ocm.filter((o) => o.dc === s.dc);
        return same.length === 0 || Math.min(...same.map((o) => Geo.haversineKm(s.lat, s.lon, o.lat, o.lon))) >= Sources.SAME_SITE_KM;
      }));
    },
  };

  // ---------------------------------------------------------------- şarj planı (Planner.kt)
  const PlanParams = {
    DETOUR_FACTOR: 1.4, ALERT_KM: 40, MIN_SOC: 5, SAME_SITE_KM: 1.0, MAX_SOC: 80, VALUE_OF_TIME: 300,
    WAIT_RHO: 0.25, SESSION_MIN: 30, UNKNOWN_PLUGS: 2, SITE_KM: 0.3,
    /** M/M/c kuyruğunda beklenen bekleme (dk). */
    erlangCWaitMin(c0, rho = 0.25, sessionMin = 30) {
      const c = Math.max(c0, 1);
      if (rho <= 0) return 0;
      const a = rho * c;
      let fact = 1, s = 0;
      for (let k = 0; k < c; k++) { if (k > 0) fact *= k; s += a ** k / fact; }
      fact *= c;
      const top = a ** c / fact / (1 - rho);
      return ((top / (s + top)) * sessionMin) / (c * (1 - rho));
    },
  };

  const G = 101;
  const Planner = {
    /**
     * Dinamik programlama: hangi hızlı istasyonlarda durulacak, her birinde %kaça kadar şarj edilecek?
     * Amaç = şarj ücreti + zamanın değeri × durak süresi; kısıtlar kötümser senaryoyla (her varış ≥ eşik).
     */
    planStops(socNow, fc, stations, capacityKwh, vehicleKw, threshold, o = {}) {
      const valueOfTime = o.valueOfTime ?? PlanParams.VALUE_OF_TIME, maxSoc = o.maxSoc ?? PlanParams.MAX_SOC;
      const dMin = o.destMin ?? threshold, destValue = o.destValueTlKwh ?? 0, pre = o.precondKwh ?? 0;
      const waitRho = o.waitRho ?? 0, backup = !!o.backup, firstStop = o.firstStop ?? null;
      const kmNow = fc.km[0];
      const cand = stations.filter((s) => s.routeKm > kmNow && s.dc).sort((a, b) => a.routeKm - b.routeKm);
      const n = cand.length, pess = 1 + FP.MARGIN;
      const pos = new Array(n + 2).fill(0);
      for (let i = 0; i < n; i++) pos[i + 1] = fc.kwhTo(cand[i].routeKm) * pess;
      pos[n + 1] = fc.kwh[fc.kwh.length - 1] * pess;
      const avg = fc.avgRate();
      const detour = new Array(n + 2).fill(0);
      for (let i = 0; i < n; i++) detour[i + 1] = cand[i].offKm * PlanParams.DETOUR_FACTOR * avg * pess;
      const kw = cand.map((s) => (s.maxKw > 0 ? s.maxKw : Pricing.UNKNOWN_DC_KW));
      const price = cand.map((s) => s.price ?? 0);
      const vot = valueOfTime / 60;
      const wait = new Array(n).fill(0);
      if (waitRho > 0) {
        const plugs = cand.map((s) => (isNaN(s.plugs) ? PlanParams.UNKNOWN_PLUGS : s.plugs));
        for (let i = 0; i < n; i++) {
          let c = 0;
          for (let j = 0; j < n; j++) if (Geo.haversineKm(cand[i].lat, cand[i].lon, cand[j].lat, cand[j].lon) <= PlanParams.SITE_KM) c += plugs[j];
          wait[i] = PlanParams.erlangCWaitMin(Math.trunc(c), waitRho);
        }
      }
      const need = new Array(n + 2).fill(0);
      if (backup) {
        for (let j = 1; j <= n; j++) {
          const b = cand.findIndex((s) => s.routeKm > cand[j - 1].routeKm + PlanParams.SAME_SITE_KM);
          const eB = b >= 0 ? pos[b + 1] - pos[j] + detour[j] + detour[b + 1] + pre : pos[n + 1] - pos[j] + detour[j];
          need[j] = Math.ceil((100 * eB) / capacityKwh) + PlanParams.MIN_SOC;
        }
      }
      let firstIdx = null;
      if (firstStop !== null) {
        const hit = cand.findIndex((s) => s.id === firstStop);
        if (hit < 0) return { feasible: false, stops: [] };
        firstIdx = hit + 1;
      }
      const dep = new Array(n + 2), arrFromI = new Array(n + 2), arrFromS = new Array(n + 2), argkOf = new Array(n + 2), minutes = new Array(n + 2);
      dep[0] = new Array(G).fill(INF);
      dep[0][Math.trunc(clamp(Math.floor(socNow - FP.SOC_MARGIN), 0, 100))] = 0;
      for (let j = 1; j <= n + 1; j++) {
        const lo = j === n + 1 ? dMin : Math.max(threshold, need[j]);
        const arr = new Array(G).fill(INF), fromI = new Array(G).fill(-1), fromS = new Array(G).fill(-1);
        const loI = Math.ceil(lo);
        for (let i = 0; i < j; i++) {
          const di = dep[i];
          if ((i === 0 && firstIdx !== null && j !== firstIdx) || !di.some((x) => isFinite(x))) continue;
          const preJ = j <= n ? pre : 0;
          const ds = Math.max(Math.ceil((100 * (pos[j] - pos[i] + detour[i] + detour[j] + preJ)) / capacityKwh), 0);
          if (ds > 100) continue;
          for (let k = 0; k < G; k++) {
            const c = k < G - ds && k >= loI ? di[k + ds] : INF;
            if (c < arr[k]) { arr[k] = c; fromI[k] = i; fromS[k] = k + ds; }
          }
        }
        arrFromI[j] = fromI; arrFromS[j] = fromS;
        if (j === n + 1) { dep[j] = arr; break; }
        const t = Pricing.cumulativeMinutes(capacityKwh, vehicleKw, kw[j - 1]);
        const c = Array.from({ length: G }, (_, g) => (price[j - 1] * capacityKwh * g) / 100 / Pricing.CHARGE_EFF + vot * t[g]);
        const fixed = vot * (Pricing.STOP_OVERHEAD_MIN + ((2 * cand[j - 1].offKm * PlanParams.DETOUR_FACTOR) / Pricing.DETOUR_SPEED_KMH) * 60 + wait[j - 1]);
        const d = new Array(G), argk = new Array(G);
        let run = INF, best = 0;
        for (let g = 0; g < G; g++) {
          const x = arr[g] - c[g];
          if (x <= run) best = Math.max(best, g);
          run = Math.min(run, x);
          argk[g] = best;
          d[g] = g > maxSoc ? INF : run + c[g] + fixed;
        }
        dep[j] = d; argkOf[j] = argk; minutes[j] = t;
      }
      const fin = dep[n + 1].map((x, g) => x - (destValue * capacityKwh * g) / 100);
      const m = Math.min(...fin);
      if (!isFinite(m)) return { feasible: false, stops: [] };
      let k = -1;
      for (let g = 0; g < G; g++) if (fin[g] === m) k = g;
      const stops = [];
      let i = arrFromI[n + 1][k], s = arrFromS[n + 1][k];
      while (i > 0) {
        const a = argkOf[i][s], st = cand[i - 1];
        const e = Pricing.billedKwh(capacityKwh, a, s);
        const cmin = minutes[i][s] - minutes[i][a];
        const smin = cmin + Pricing.STOP_OVERHEAD_MIN + ((2 * st.offKm * PlanParams.DETOUR_FACTOR) / Pricing.DETOUR_SPEED_KMH) * 60 + wait[i - 1];
        stops.unshift({ station: st, arriveSoc: a, departSoc: s, kwh: e, costTl: e * price[i - 1], chargeMin: cmin, stopMin: smin,
          kmAhead: st.routeKm - kmNow, kw: Math.min(kw[i - 1], vehicleKw), waitMin: wait[i - 1] });
        const ni = arrFromI[i][a], ns = arrFromS[i][a];
        i = ni; s = ns;
      }
      return { feasible: true, stops, costTl: sum(stops.map((x) => x.costTl)), stopMin: sum(stops.map((x) => x.stopMin)), destSoc: k, score: m, backup };
    },

    /** Yedek güvencesi açıkken yedekli plan yoksa yedeksiz plana döner (uygulamadaki gibi; plan.backup false olur). */
    planWithFallback(socNow, fc, stations, cap, vkw, thr, o) {
      let p = Planner.planStops(socNow, fc, stations, cap, vkw, thr, o);
      if (!p.feasible && o.backup) p = Planner.planStops(socNow, fc, stations, cap, vkw, thr, Object.assign({}, o, { backup: false }));
      return p;
    },
  };

  /** Plan seçenekleri: en ucuz (0 TL/sa), kullanıcının ayarı, en hızlı (3000 TL/sa); aynı planı verenler birleşir. */
  const PlanOptions = {
    CHEAPEST: 0, FASTEST: 3000,
    merge(raw) {
      const out = [];
      const key = (p) => p.stops.map((s) => s.station.id + ":" + Math.round(s.departSoc)).join(" ");
      for (const [label, vot, plan] of raw) {
        if (!plan.feasible) continue;
        const i = out.findIndex((o) => key(o.plan) === key(plan));
        if (i >= 0) out[i].labels.push(label); else out.push({ labels: [label], vot, plan });
      }
      return out.sort((a, b) => a.plan.costTl - b.plan.costTl);
    },
  };

  /** İstasyon haritası: fiyat, tesis soketi, bekleme; filtre ve uzaklık sırası (StationExplorer.kt). */
  const Explorer = {
    sitePlugs(st) {
      const p = st.map((s) => (isNaN(s.plugs) ? PlanParams.UNKNOWN_PLUGS : s.plugs));
      return st.map((si) => {
        let c = 0;
        st.forEach((sj, j) => { if (sj.dc === si.dc && Geo.haversineKm(si.lat, si.lon, sj.lat, sj.lon) <= PlanParams.SITE_KM) c += p[j]; });
        return c;
      });
    },
    enrich(stations, ops, lat, lon) {
      const priced = Pricing.applyOperatorDefaults(stations, ops);
      const acs = ops.map((o) => o.ac).filter((x) => x !== null);
      const medianAc = acs.length ? Pricing.median(acs) : null;
      const plugs = Explorer.sitePlugs(priced);
      return priced.map((s, i) => {
        const op = s.isletmeci ? ops.find((o) => o.isletmeci === s.isletmeci) : null;
        const price = s.dc ? s.price : (op && op.ac !== null ? op.ac : medianAc);
        const known = s.dc ? !!(op && op.dc !== null) : !!(op && op.ac !== null);
        return { station: s, distanceKm: Geo.haversineKm(lat, lon, s.lat, s.lon), price, priceKnown: known, sitePlugs: plugs[i],
          waitMin: s.dc ? PlanParams.erlangCWaitMin(Math.trunc(plugs[i])) : 0, source: s.id.startsWith("ocm/") ? "Open Charge Map" : "OpenStreetMap" };
      });
    },
    apply(items, f, radiusKm = INF) {
      return items.filter((it) => {
        const s = it.station;
        return it.distanceKm <= radiusKm && (f.kind === "all" || (f.kind === "dc") === s.dc) && (f.minKw <= 0 || s.maxKw >= f.minKw) &&
          !(f.excludeTesla && s.isletmeci === "Tesla Supercharger");
      }).sort((a, b) => a.distanceKm - b.distanceKm);
    },
    powerText: (s) => (s.maxKw > 0 ? `${Math.trunc(s.maxKw)} kW` : "güç bilinmiyor"),
  };

  // ---------------------------------------------------------------- rota ızgarası, eğim, tünel/köprü (RouteBuilder.kt)
  const Route = {
    OSRM_SPEED_FACTOR: 0.8, SMOOTH_POINTS: 5, MAX_GRADE: 0.08, STRUCT_RADIUS_M: 25,
    /** "Ad @enlem,boylam": istasyon haritasından "Buraya git"; adres araması yapılmaz. */
    parseCoord(q) {
      const m = /^(.*?)\s*@\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(q);
      return m ? { lat: Number(m[2]), lon: Number(m[3]), name: m[1].trim() || q } : null;
    },
    /** OSRM rotasını 100 m'lik noktalara böler; limit = OSRM beklenen hızı / 0,8. */
    grid(o) {
      const cum = [0];
      for (let i = 0; i < o.segM.length; i++) cum.push(cum[i] + o.segM[i] / 1000);
      const step = FP.STEP_KM, n = Math.max(1, Math.trunc(cum[cum.length - 1] / step));
      const lat = new Array(n), lon = new Array(n), lim = new Array(n);
      let s = 0;
      for (let i = 0; i < n; i++) {
        const x = i * step;
        while (s < o.segM.length - 1 && cum[s + 1] <= x) s++;
        const f = o.segM[s] > 0 ? clamp((x - cum[s]) / (o.segM[s] / 1000), 0, 1) : 0;
        lat[i] = o.lat[s] + f * (o.lat[s + 1] - o.lat[s]);
        lon[i] = o.lon[s] + f * (o.lon[s + 1] - o.lon[s]);
        lim[i] = Math.max((o.segSpeed[s] * 3.6) / Route.OSRM_SPEED_FACTOR, 5);
      }
      return { lat, lon, lim };
    },
    /** Yükseklikten eğim: eksikler doğrusal, 500 m ortalanmış yumuşatma, merkezi fark, ±%8. */
    grades(raw) {
      const n = raw.length;
      if (n < 2) return new Array(n).fill(0);
      const e = raw.slice();
      const known = [];
      e.forEach((x, i) => { if (!isNaN(x)) known.push(i); });
      if (!known.length) return new Array(n).fill(0);
      for (let i = 0; i < n; i++) if (isNaN(e[i])) {
        const ki = searchLeft(known, i);
        const a = ki > 0 ? known[ki - 1] : null, b = ki < known.length ? known[ki] : null;
        e[i] = a === null ? e[b] : b === null ? e[a] : e[a] + ((e[b] - e[a]) * (i - a)) / (b - a);
      }
      const half = Math.trunc(Route.SMOOTH_POINTS / 2);
      const sm = e.map((_, i) => {
        const lo = Math.max(0, i - half), hi = Math.min(n - 1, i + Route.SMOOTH_POINTS - 1 - half);
        let s = 0; for (let k = lo; k <= hi; k++) s += e[k];
        return s / (hi - lo + 1);
      });
      const dx = FP.STEP_KM * 1000;
      return sm.map((_, i) => {
        const g = i === 0 ? (sm[1] - sm[0]) / dx : i === n - 1 ? (sm[n - 1] - sm[n - 2]) / dx : (sm[i + 1] - sm[i - 1]) / (2 * dx);
        return clamp(g, -Route.MAX_GRADE, Route.MAX_GRADE);
      });
    },
    /** Tünel/köprü noktaları ve iki komşusu yok sayılır; grades() aralarını doğrusal doldurur. */
    applyStructures(raw, mask) {
      return raw.map((x, i) => (mask[i] || (i > 0 && mask[i - 1]) || (i < raw.length - 1 && mask[i + 1]) ? NaN : x));
    },
    /** Rotanın her noktası için 25 m içinde tünel/köprü yolu var mı (yerel düz izdüşüm). */
    structureMask(lat, lon, ways, radiusM = Route.STRUCT_RADIUS_M) {
      const m = new Array(lat.length).fill(false);
      const lat0 = lat.length ? sum(lat) / lat.length : 0;
      const kx = 111.32 * Math.cos((lat0 * Math.PI) / 180), ky = 110.57, r = radiusM / 1000;
      for (const w of ways) {
        const g = w.geometry; if (!g) continue;
        const xs = [], ys = [];
        for (const o of g) if (o) { xs.push(o.lon * kx); ys.push(o.lat * ky); }
        if (xs.length < 2) continue;
        const minX = Math.min(...xs) - r, maxX = Math.max(...xs) + r, minY = Math.min(...ys) - r, maxY = Math.max(...ys) + r;
        for (let i = 0; i < lat.length; i++) {
          if (m[i]) continue;
          const px = lon[i] * kx, py = lat[i] * ky;
          if (px < minX || px > maxX || py < minY || py > maxY) continue;
          for (let j = 0; j < xs.length - 1; j++) {
            const ax = xs[j], ay = ys[j], dx = xs[j + 1] - ax, dy = ys[j + 1] - ay, l2 = dx * dx + dy * dy;
            const t = l2 > 0 ? clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1) : 0;
            const ex = ax + t * dx - px, ey = ay + t * dy - py;
            if (ex * ex + ey * ey <= r * r) { m[i] = true; break; }
          }
        }
      }
      return m;
    },
  };

  // ---------------------------------------------------------------- yol boyu sıcaklık (Weather.kt)
  const Weather = {
    SAMPLE_KM: 25,
    at(h, t) {
      const time = h.time, temp = h.temp;
      if (t <= time[0]) return temp[0];
      if (t >= time[time.length - 1]) return temp[temp.length - 1];
      let i = 1; while (time[i] < t) i++;
      const w = (t - time[i - 1]) / (time[i] - time[i - 1]);
      return temp[i - 1] + w * (temp[i] - temp[i - 1]);
    },
    sampleIndices(route) {
      const every = Math.trunc(Weather.SAMPLE_KM / FP.STEP_KM), out = [];
      for (let i = 0; i < route.km.length; i++) if (i % every === 0) out.push(i);
      if (out[out.length - 1] !== route.km.length - 1) out.push(route.km.length - 1);
      return out;
    },
    /** Her 100 m'den geçilecek saatteki sıcaklık (en yakın örnek noktanın saatlik tahmini). */
    segmentTemps(route, sampleIdx, hourly, startEpochS, coef = DEFAULT_COEF) {
      const out = new Array(route.km.length);
      let tS = startEpochS, k = 0;
      for (let i = 0; i < route.km.length; i++) {
        const fast = route.limit[i] >= FP.FAST_LIMIT;
        const v = Math.max((fast ? coef.rFast : coef.rSlow) * route.limit[i], 5);
        while (k + 1 < sampleIdx.length && Math.abs(sampleIdx[k + 1] - i) < Math.abs(sampleIdx[k] - i)) k++;
        out[i] = Weather.at(hourly[k], tS);
        tS += (FP.STEP_KM / v) * 3600;
      }
      for (let i = 0; i < out.length; i++) if (isNaN(out[i])) out[i] = i > 0 && !isNaN(out[i - 1]) ? out[i - 1] : 15;
      return out;
    },
  };

  Object.assign(EV, { profile, precondKwh, PRECOND_T, Physics, EnergyIntegrator, FP, DEFAULT_COEF, searchLeft, interp, Forecast,
    routeProfile, Forecaster, Geo, Csv, Pricing, HomeCharging, Emissions, StationFilter, Sources, PlanParams, Planner, PlanOptions, Explorer,
    Route, Weather });
})();
