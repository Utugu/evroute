// EVRoute web arayüzü: harita + rota planlayıcı + istasyon haritası + ayarlar.
// Hesaplar core.js'te (Android'le birebir aynı, test.html), ağ çağrıları services.js'te.
(function () {
  const EV = window.EV;
  const { Services, Pricing, HomeCharging, StationFilter, Sources, Planner, PlanOptions, PlanParams, Forecaster, Weather, Explorer, Geo,
    FP, DEFAULT_COEF } = EV;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const nf = (x, d = 0) => Number(x).toLocaleString("tr-TR", { minimumFractionDigits: d, maximumFractionDigits: d });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const hm = (min) => (min >= 60 ? `${Math.floor(min / 60)} sa ${Math.round(min % 60)} dk` : `${Math.round(min)} dk`);

  // ------------------------------------------------------------------ veri ve ayarlar
  const OPS = Pricing.parseTable(EV.DATA.pricesCsv);
  const TARIFFS = HomeCharging.parse(EV.DATA.tariffsCsv);
  const EMIS = EV.Emissions.parse(EV.DATA.emissionCsv, EV.DATA.provincesCsv);
  const PROFILES = EV.DATA.profiles.map((p) => EV.profile(p));
  const KEY = "evroute.settings", OCM_KEY = "evroute.ocm";
  const S = Object.assign({ vehicle: "TOGG_T10X", soc0: 90, thr: 20, maxSoc: 80, vot: 300, exclTesla: false, safety: true, home: "",
    stTesla: false }, JSON.parse(localStorage.getItem(KEY) || "{}"));
  const save = () => localStorage.setItem(KEY, JSON.stringify(S));
  if (!PROFILES.some((p) => p.id === S.vehicle)) S.vehicle = PROFILES[0].id;

  // ------------------------------------------------------------------ harita
  const map = L.map("map", { zoomControl: false, preferCanvas: true });
  L.control.zoom({ position: "topright" }).addTo(map);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> katkıcıları' }).addTo(map);
  const canvas = L.canvas({ padding: 0.3 });
  new ResizeObserver(() => map.invalidateSize()).observe($("map"));
  const planLayer = L.layerGroup().addTo(map), stationLayer = L.layerGroup();
  const pin = (cls, txt) => L.divIcon({ className: "", html: `<div class="pin ${cls}"><span>${txt}</span></div>`, iconSize: [26, 26], iconAnchor: [13, 26], popupAnchor: [0, -24] });
  const panelPad = () => (window.innerWidth > 760 ? { paddingTopLeft: [440, 30], paddingBottomRight: [40, 30] } : { paddingTopLeft: [20, 20], paddingBottomRight: [20, window.innerHeight * 0.62] });
  map.fitBounds([[36.0, 26.0], [42.1, 44.8]], panelPad());   // Türkiye, panelin kapladığı alan hariç

  // ------------------------------------------------------------------ sekmeler
  document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));
  function showTab(t) {
    document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === t));
    document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("active", s.id === "tab-" + t));
    if (t === "stations") { map.removeLayer(planLayer); stationLayer.addTo(map); if (!ST.raw) { if (map.getZoom() < 10) map.setView([39.9208, 32.8541], 12); searchArea(); } }   // varsayılan Kızılay (uygulamadaki gibi)
    else if (t === "plan") { map.removeLayer(stationLayer); planLayer.addTo(map); }
    $("panel").classList.remove("min");
  }
  $("collapse").addEventListener("click", () => $("panel").classList.toggle("min"));

  // ------------------------------------------------------------------ form
  const veh = $("vehicle");
  PROFILES.forEach((p) => veh.add(new Option(p.name, p.id)));
  veh.value = S.vehicle;
  const home = $("home");
  home.add(new Option("Yok (hedefte şarj cihazı yok)", ""));
  TARIFFS.forEach((t) => home.add(new Option(t.name, t.id)));
  home.value = S.home;
  $("soc0").value = S.soc0; $("thr").value = S.thr; $("maxsoc").value = S.maxSoc; $("vot").value = S.vot;
  $("excl-tesla").checked = S.exclTesla; $("safety").checked = S.safety; $("st-tesla").checked = S.stTesla;
  $("ocm").value = localStorage.getItem(OCM_KEY) || "";

  function vehicleInfo() {
    const p = PROFILES.find((x) => x.id === veh.value);
    $("vehicle-info").textContent = `${nf(p.capacityKwh, 1)} kWh kullanılabilir · DC en çok ${nf(p.dcMaxKw)} kW · ${nf(p.massKg)} kg` +
      (p.precondKwhPerC > 0 ? " · LFP (soğukta ön ısıtma)" : "") + (p.calibrated ? " · gerçek veriyle kalibre" : "");
  }
  function homeInfo() {
    const t = TARIFFS.find((x) => x.id === home.value);
    $("home-info").textContent = t ? `Vergiler dahil ${nf(t.tlKwh, 2)} TL/kWh (bataryaya giren ${nf(t.batteryTlKwh, 2)} TL). Evde şarj edeceğin için varışta %${HomeCharging.DEST_MIN} yeterli sayılır.` : "";
  }
  function ocmInfo() { $("ocm-info").textContent = $("ocm").value.trim() ? "Anahtar kayıtlı (yalnız bu tarayıcıda)." : "Anahtar yok: yalnız OpenStreetMap istasyonları."; }
  vehicleInfo(); homeInfo(); ocmInfo();

  const labels = () => { $("soc0-v").textContent = "%" + $("soc0").value; $("thr-v").textContent = "%" + $("thr").value; $("max-v").textContent = "%" + $("maxsoc").value; };
  labels();
  let recomputeTimer;
  function onSetting() {
    Object.assign(S, { vehicle: veh.value, soc0: +$("soc0").value, thr: +$("thr").value, maxSoc: +$("maxsoc").value, vot: Math.max(0, +$("vot").value || 0),
      exclTesla: $("excl-tesla").checked, safety: $("safety").checked, home: home.value, stTesla: $("st-tesla").checked });
    save(); labels(); vehicleInfo(); homeInfo();
    if (R.route) { clearTimeout(recomputeTimer); recomputeTimer = setTimeout(compute, 150); }
  }
  ["vehicle", "soc0", "thr", "maxsoc", "vot", "excl-tesla", "safety", "home", "temp"].forEach((id) => $(id).addEventListener("input", onSetting));
  $("st-tesla").addEventListener("input", () => { onSetting(); renderStations(); });
  $("ocm").addEventListener("change", () => { const k = $("ocm").value.trim(); if (k) localStorage.setItem(OCM_KEY, k); else localStorage.removeItem(OCM_KEY); ocmInfo(); });
  $("ocm-clear").addEventListener("click", () => { $("ocm").value = ""; localStorage.removeItem(OCM_KEY); ocmInfo(); });
  const ocmKey = () => (localStorage.getItem(OCM_KEY) || "").trim();

  // yer önerileri (Nominatim: saniyede en çok 1 istek → 700 ms bekleme)
  const picked = { from: null, to: null };
  function suggestBox(id) {
    const inp = $(id), ul = $(id + "-suggest");
    let timer, seq = 0;
    inp.addEventListener("input", () => {
      picked[id] = null; clearTimeout(timer);
      const q = inp.value, my = ++seq;
      timer = setTimeout(async () => {
        try {
          const res = await Services.suggest(q);
          if (my !== seq) return;
          ul.innerHTML = res.map((r, i) => `<li data-i="${i}">${esc(r.name)}</li>`).join("");
          ul.querySelectorAll("li").forEach((li) => li.addEventListener("mousedown", (e) => {
            e.preventDefault(); const r = res[+li.dataset.i]; inp.value = r.name; picked[id] = r; ul.innerHTML = "";
          }));
        } catch (e) { ul.innerHTML = ""; }
      }, 700);
    });
    inp.addEventListener("blur", () => setTimeout(() => (ul.innerHTML = ""), 150));
  }
  suggestBox("from"); suggestBox("to");
  $("swap").addEventListener("click", () => {
    [$("from").value, $("to").value] = [$("to").value, $("from").value];
    [picked.from, picked.to] = [picked.to, picked.from];
  });
  $("locate").addEventListener("click", () => {
    if (!navigator.geolocation) return status("Tarayıcı konum vermiyor.", true);
    status("Konum alınıyor…");
    navigator.geolocation.getCurrentPosition((p) => {
      const c = { lat: p.coords.latitude, lon: p.coords.longitude, name: "Konumum" };
      $("from").value = `Konumum @${c.lat.toFixed(5)},${c.lon.toFixed(5)}`; picked.from = c; status("");
      map.setView([c.lat, c.lon], 12);
    }, (e) => status("Konum alınamadı: " + e.message, true), { enableHighAccuracy: true, timeout: 15000 });
  });
  function status(msg, err) { $("status").textContent = msg; $("status").classList.toggle("err", !!err); }

  // ------------------------------------------------------------------ planlama
  const R = {};   // son rota: route, from, to, osrm, stations, rawCount, temps, tNow, srcText
  $("go").addEventListener("click", plan);
  async function plan() {
    const btn = $("go");
    btn.disabled = true;
    try {
      status("Başlangıç ve varış aranıyor…");
      const from = picked.from || (await Services.geocode($("from").value));
      if (!from) throw new Error(`"${$("from").value}" bulunamadı`);
      const to = picked.to || (await Services.geocode($("to").value));
      if (!to) throw new Error(`"${$("to").value}" bulunamadı`);
      const t0 = Date.now();
      const b = await Services.buildRoute(from, to, status);
      Object.assign(R, { route: b.route, osrm: b.osrm, from, to, structurePoints: b.structurePoints, elevOk: b.elevOk, stations: [], srcText: "" });
      drawRouteBase();

      status("Hava durumu alınıyor (Open-Meteo)…");
      R.tNow = null;
      try {
        R.tNow = await Services.currentTemp(from.lat, from.lon);
        const h = await Services.routeHourly(b.route);
        b.route.temp = Weather.segmentTemps(b.route, h.idx, h.hourly, Date.now() / 1000, DEFAULT_COEF);
      } catch (e) { b.route.temp = []; }

      status("Şarj istasyonları alınıyor (OpenStreetMap" + (ocmKey() ? " + Open Charge Map" : "") + ")…");
      await loadRouteStations(from);
      compute();
      status(`Hazır (${Math.round((Date.now() - t0) / 1000)} sn).`);
    } catch (e) {
      console.error(e);
      status("Hata: " + (e.message || e), true);
    } finally { btn.disabled = false; }
  }

  async function loadRouteStations(from) {
    const route = R.route;
    let osm = null;
    for (let a = 1; a <= 3 && !osm; a++) {
      try { osm = Sources.parseOsm(await Services.stationsAlong(route, 2000)); }
      catch (e) { if (a < 3) { status(`İstasyonlar alınamadı, yeniden deneniyor (${a}/2)…`); await sleep(20000); } }
    }
    let ocm = [];
    const key = ocmKey();
    if (key) { try { ocm = Sources.parseOcm(await Services.ocmBox(route, key)); } catch (e) { ocm = null; } }
    if (!osm && !(ocm && ocm.length)) { R.stations = []; R.srcText = "istasyonlar alınamadı"; return; }
    let origin = new Set();
    try { origin = (await Services.originNames(from.lat, from.lon)).names; } catch (e) { /* karşı yön filtresi adsız */ }
    const st = StationFilter.project(Sources.merge(ocm || [], osm || []), route.lat, route.lon, route.km, 5.0)
      .filter((s) => !StationFilter.opposite(s, route.lat, route.lon, origin));
    R.stations = Pricing.applyOperatorDefaults(st, OPS);
    const src = [osm ? "OSM" : null, ocm && ocm.length ? "OCM" : null].filter(Boolean).join(" + ");
    R.srcText = `${R.stations.length} istasyon (${R.stations.filter((s) => s.dc).length} hızlı, ${src})` + (key ? "" : " · OCM anahtarı yok");
  }

  /** Rota hazırken ayar değişince ağsız yeniden hesaplanır (TripEngine.update'in yolculuk başındaki karşılığı). */
  function compute() {
    const route = R.route; if (!route) return;
    const p = PROFILES.find((x) => x.id === S.vehicle);
    const tIn = $("temp").value.trim();
    const tAmb = tIn !== "" ? Number(tIn) : R.tNow ?? 15;
    const fc = Forecaster.forecastRoute(route, 0, route.lengthKm, DEFAULT_COEF, p, tAmb);
    const cap = p.capacityKwh, total = fc.kwh[fc.kwh.length - 1];
    const [kt, ktp] = Forecaster.thresholdsAhead(S.soc0, S.thr, fc, cap);
    const tariff = TARIFFS.find((t) => t.id === S.home) || null;
    const destMin = tariff ? HomeCharging.DEST_MIN : S.thr;
    const pre = EV.precondKwh(p, tAmb);
    const pess = (100 * (1 + FP.MARGIN)) / cap;
    const socDestP = S.soc0 - FP.SOC_MARGIN - pess * total, socDest = S.soc0 - (100 * total) / cap;
    const st = R.stations.filter((s) => !(S.exclTesla && s.isletmeci === "Tesla Supercharger"));
    const o = { maxSoc: S.maxSoc, destMin, destValueTlKwh: tariff ? tariff.batteryTlKwh : 0, precondKwh: pre,
      waitRho: S.safety ? PlanParams.WAIT_RHO : 0, backup: S.safety };
    let options = [], emergency = null;
    const enough = socDestP >= destMin;
    if (!enough) {
      const priced = st.some((s) => s.dc && s.price != null);
      const list = [priced ? ["En ucuz", PlanOptions.CHEAPEST] : null, ["Senin ayarın", S.vot], ["En hızlı", PlanOptions.FASTEST]].filter(Boolean);
      options = PlanOptions.merge(list.map(([l, v]) => [l, v, Planner.planWithFallback(S.soc0, fc, st, cap, p.dcMaxKw, S.thr, Object.assign({ valueOfTime: v }, o))]));
      if (!options.length) {
        const avg = fc.avgRate();
        let reach = st.map((s) => ({ s, arr: S.soc0 - FP.SOC_MARGIN - pess * (fc.kwhTo(s.routeKm) + s.offKm * PlanParams.DETOUR_FACTOR * avg) - (s.dc ? (100 * pre) / cap : 0) }))
          .filter((x) => x.arr >= PlanParams.MIN_SOC);
        if (reach.some((x) => x.s.dc)) reach = reach.filter((x) => x.s.dc);
        // yolculuk öncesi planlamada en yararlısı: kötümser tahminle ulaşılabilen EN UZAK istasyon (uygulamada canlıda en yakın)
        emergency = reach.sort((a, b) => b.s.routeKm - a.s.routeKm)[0] || null;
      }
    }
    const prevSel = R.sel && options.find((x) => x.labels.some((l) => R.sel.includes(l)));
    const sel = prevSel || options.find((x) => x.labels.includes("Senin ayarın")) || options[0] || null;
    Object.assign(R, { p, tAmb, fc, kt, ktp, tariff, destMin, socDest, socDestP, options, emergency, enough, current: sel, sel: sel ? sel.labels : null, pre });
    render();
  }

  // ------------------------------------------------------------------ çizim: rota
  function drawRouteBase() {
    planLayer.clearLayers();
    const r = R.route;
    const ll = r.lat.map((x, i) => [x, r.lon[i]]);
    L.polyline(ll, { color: "#12262C", weight: 8, opacity: 0.35 }).addTo(planLayer);
    R.line = L.polyline(ll, { color: "#1F65BD", weight: 5 }).addTo(planLayer);
    L.marker([R.from.lat, R.from.lon], { icon: pin("a", "A") }).bindPopup("<b>Başlangıç</b><br>" + esc(R.from.name)).addTo(planLayer);
    L.marker([R.to.lat, R.to.lon], { icon: pin("b", "B") }).bindPopup("<b>Varış</b><br>" + esc(R.to.name)).addTo(planLayer);
    map.fitBounds(R.line.getBounds(), panelPad());
  }

  let dynLayer = L.layerGroup().addTo(planLayer);
  function routeIdx(km) { return Math.min(R.route.km.length - 1, Math.max(0, Math.round(km / FP.STEP_KM))); }

  function render() {
    planLayer.removeLayer(dynLayer); dynLayer = L.layerGroup().addTo(planLayer);
    const plan = R.current ? R.current.plan : null;
    const stopIds = new Set(plan ? plan.stops.map((s) => s.station.id) : []);
    // rotadaki hızlı istasyonlar (gri)
    for (const s of R.stations) {
      if (!s.dc || stopIds.has(s.id) || (S.exclTesla && s.isletmeci === "Tesla Supercharger")) continue;
      L.circleMarker([s.lat, s.lon], { renderer: canvas, radius: 5, color: "#fff", weight: 1, fillColor: "#7F8C91", fillOpacity: 0.9 })
        .bindPopup(stationPopup(s)).addTo(dynLayer);
    }
    // eşik noktası
    if (R.kt + 0 < R.route.lengthKm) {
      const i = routeIdx(R.kt);
      L.marker([R.route.lat[i], R.route.lon[i]], { icon: pin("t", "!") })
        .bindPopup(`<b>Eşik noktası</b><br>Şarj durmadan giderse km ${nf(R.kt)} civarında %${S.thr}'e iner (kötümser km ${nf(R.ktp)}).`).addTo(dynLayer);
    }
    if (plan) plan.stops.forEach((s, k) => L.marker([s.station.lat, s.station.lon], { icon: pin("s", k + 1), zIndexOffset: 500 })
      .bindPopup(stationPopup(s.station, s)).addTo(dynLayer));
    if (R.emergency) L.marker([R.emergency.s.lat, R.emergency.s.lon], { icon: pin("s", "!"), zIndexOffset: 500 }).bindPopup(stationPopup(R.emergency.s)).addTo(dynLayer);

    $("results").hidden = false;
    renderSummary(plan);
    renderEmissions();
    renderChart(plan);
    renderOptions();
    renderStops(plan);
  }

  function stationPopup(s, stop) {
    const op = s.isletmeci || s.operator || "işletmeci bilinmiyor";
    let h = `<b>${esc(s.name || op)}</b><br>${esc(op)} · ${s.dc ? "DC" : "AC"} ${Explorer.powerText(s)}<br>km ${nf(s.routeKm, 1)} · rotadan ${nf(s.offKm, 1)} km`;
    if (s.price != null) h += `<br>${nf(s.price, 2)} TL/kWh`;
    if (stop) h += `<br><b>Varış %${nf(stop.arriveSoc)} → %${nf(stop.departSoc)}</b> · ${nf(stop.costTl)} TL`;
    return h;
  }

  function renderSummary(plan) {
    const r = R.route, fc = R.fc, p = R.p;
    const total = fc.kwh[fc.kwh.length - 1];
    const driveMin = R.osrm.durationS / 60 / 0.95;   // OSRM süresi limit × 0,8 hızla; tipik tempo ~limit × 0,95 (sürücü r) değil, yaklaşık
    const temps = r.temp.length ? r.temp.map((t) => t + (R.tAmb - r.temp[0])) : [R.tAmb];
    const climb = r.elev ? r.grade.reduce((s, g) => s + Math.max(g, 0) * FP.STEP_KM * 1000, 0) : null;
    let banner;
    if (R.enough) banner = `<div class="banner ok">Şarj varışa yetiyor<small>Varışta beklenen %${nf(R.socDest)}, kötümser %${nf(R.socDestP)} (alt sınır %${nf(R.destMin)}).</small></div>`;
    else if (plan) {
      const warn = S.safety && !plan.backup ? `<div class="banner warn">Yedek istasyon garanti edilemedi<small>Bir durak doluysa ya da arızalıysa sonraki hızlı istasyona yetecek şarj kalmayabilir.</small></div>` : "";
      banner = `<div class="banner ok">${plan.stops.length} şarj durağı · ${nf(plan.costTl)} TL · ${hm(plan.stopMin)} durak<small>Varışta kötümser %${nf(plan.destSoc)}.${R.tariff ? ` Evde %80'e tamamlama ${nf(HomeCharging.fillCostTl(p.capacityKwh, plan.destSoc, R.tariff))} TL.` : ""}</small></div>` + warn;
    } else {
      const e = R.emergency;
      banner = `<div class="banner err">Bu ayarlarla eşiğin üstünde kalan plan yok<small>${e ? `Kötümser tahminle ulaşılabilen en uzak hızlı istasyon: ${esc(e.s.name || e.s.operator)} (km ${nf(e.s.routeKm)}, varışta ~%${nf(e.arr)}). ` : ""}` +
        `Eşiği düşürmeyi, en fazla şarjı yükseltmeyi${ocmKey() ? "" : " ya da Ayarlar'dan Open Charge Map anahtarı eklemeyi"} dene.</small></div>`;
    }
    const sel = plan ? plan.stopMin : 0;
    $("summary").innerHTML = `
      <h3>${esc(shortName(R.from.name))} → ${esc(shortName(R.to.name))}</h3>
      <div class="big">
        <div class="metric"><b>${nf(r.lengthKm)} km</b><small>mesafe</small></div>
        <div class="metric"><b>${hm(driveMin + sel)}</b><small>süre (duraklar dahil)</small></div>
        <div class="metric"><b>${nf(total, 1)} kWh</b><small>${nf((100 * total) / r.lengthKm, 1)} kWh/100 km</small></div>
      </div>
      <div class="big">
        <div class="metric"><b>km ${R.kt < r.lengthKm ? nf(R.kt) : "—"}</b><small>%${S.thr} eşiğine iniş${R.kt < r.lengthKm ? ` (kötümser ${nf(R.ktp)})` : " yok"}</small></div>
        <div class="metric"><b>${nf(Math.min(...temps))}…${nf(Math.max(...temps))} °C</b><small>yol boyu sıcaklık</small></div>
        <div class="metric"><b>${climb != null ? nf(climb) + " m" : "—"}</b><small>toplam tırmanış</small></div>
      </div>
      ${banner}
      <p class="status">${esc(R.srcText)}${R.structurePoints > 0 ? ` · ${nf(R.structurePoints / 10, 1)} km tünel/köprü düzeltildi` : ""}${R.elevOk ? "" : " · yükseklik alınamadı (eğimsiz)"}${R.pre > 0 ? ` · ön ısıtma ${nf(R.pre, 1)} kWh/durak` : ""}</p>`;
  }
  const shortName = (n) => String(n).split(",").slice(0, 2).join(",").replace(/\s*@.*$/, "");

  /** Çevre etkisi: rotanın tahmini enerjisi × şebeke katsayısı; benzinli/hibrit aynı mesafe (Şener 2026). */
  function renderEmissions() {
    const r = R.route, km = r.lengthKm;
    if (R.emisRoute !== r) { R.emisRoute = r; R.emisReg = EV.Emissions.regionalFactor(r.lat, r.lon, EMIS); }
    const e = EV.Emissions.route(R.fc.kwh[R.fc.kwh.length - 1], km, EMIS.f, R.emisReg);
    const max = Math.max(e.kg, e.petrol, e.hybrid);
    const bar = (name, kg, cls) => `<div class="em-row"><span>${name}</span><div class="em-track"><i class="${cls}" style="width:${(100 * kg) / max}%"></i></div><b>${nf(kg, 1)} kg</b></div>`;
    const diff = 100 * (1 - e.kg / e.petrol);
    $("emissions").innerHTML = `<h3>Çevre etkisi</h3>
      <div class="em-big"><b>${nf(e.kg, 1)} kg CO₂e</b> <small>${nf(e.gKm)} g/km · benzinliye göre %${nf(Math.abs(diff))} ${diff >= 0 ? "daha az" : "daha fazla"}</small></div>
      ${bar("Bu araç", e.kg, "ev")}${bar("Hibrit", e.hybrid, "")}${bar("Benzinli", e.petrol, "")}
      <p class="muted">Elektriğin üretiminden doğan sera gazı: şebekeden ${nf(e.gridKwh, 1)} kWh × ${nf(EMIS.f.sebeke_ulusal, 2)} kg (Türkiye ortalaması).
        ${e.kgRegional != null ? `Geçtiğin bölgelerin katsayısıyla ${nf(e.kgRegional, 1)} kg.` : "Rota Türkiye dışına çıkıyor: değer Türkiye elektriğine göredir."}
        Araç ve batarya üretimi de sayılırsa: bu araç ${nf(e.kgLife, 1)}, hibrit ${nf(e.hybridLife, 1)}, benzinli ${nf(e.petrolLife, 1)} kg.</p>
      <p class="muted">Benzinli ve hibrit için sabit ortalama tüketim kullanılır; yokuş, hız ve soğuk yalnız bu araçta hesaba katılır.
        Kaynak: <a href="https://doi.org/10.36306/konjes.1768557" target="_blank" rel="noopener">Şener (2026)</a>.</p>`;
  }

  function renderOptions() {
    const box = $("options");
    if (!R.options.length || R.enough) { box.innerHTML = ""; return; }
    box.innerHTML = R.options.map((o, i) => `<button class="opt ${o === R.current ? "on" : ""}" data-i="${i}">
      <div class="lab">${esc(o.labels.join(" · "))}</div><div class="tl">${nf(o.plan.costTl)} TL</div>
      <small>${o.plan.stops.length} durak · ${hm(o.plan.stopMin)}</small></button>`).join("");
    box.querySelectorAll(".opt").forEach((b) => b.addEventListener("click", () => {
      R.current = R.options[+b.dataset.i]; R.sel = R.current.labels; render();
    }));
  }

  function renderStops(plan) {
    const box = $("stops"), p = R.p;
    if (R.enough || !plan) { box.hidden = true; return; }
    box.hidden = false;
    let h = `<h3>Şarj durakları</h3><div class="stop"><div class="n dest" style="background:#1A7F37">A</div><div><div class="t">${esc(shortName(R.from.name))}</div>
      <div class="s">Çıkış %${S.soc0}</div></div></div>`;
    plan.stops.forEach((s, k) => {
      const st = s.station, op = st.isletmeci || st.operator || "işletmeci bilinmiyor";
      h += `<div class="stop"><div class="n">${k + 1}</div><div>
        <div class="t">${esc(st.name || op)}${st.offKm > 0.3 ? `<span class="tag">rotadan ${nf(st.offKm, 1)} km</span>` : ""}</div>
        <div class="s">${esc(op)} · km ${nf(st.routeKm)} · ${Explorer.powerText(st)}${st.price != null ? ` · ${nf(st.price, 2)} TL/kWh` : ""}</div>
        <div><span class="soc-bar">%${nf(s.arriveSoc)} → %${nf(s.departSoc)}</span> · ${nf(s.kwh, 1)} kWh · <b>${nf(s.costTl)} TL</b> · şarj ${nf(s.chargeMin)} dk${s.waitMin >= 0.5 ? ` + bekleme ~${nf(s.waitMin)} dk` : ""}</div>
      </div></div>`;
    });
    h += `<div class="stop"><div class="n dest">B</div><div><div class="t">${esc(shortName(R.to.name))}</div>
      <div class="s">Varışta kötümser %${nf(plan.destSoc)}${R.tariff ? ` · evde %80'e ${nf(HomeCharging.fillCostTl(p.capacityKwh, plan.destSoc, R.tariff))} TL (${esc(R.tariff.name)})` : ""}</div></div></div>`;
    h += `<p class="muted" style="margin:8px 0 0;font-size:12px">Durak süresi: şarj + 5 dk park/ödeme + sapma${S.safety ? " + bekleme" : ""}. Fiyatlar Ekim 2026, değişmiş olabilir.</p>`;
    box.innerHTML = h;
  }

  // ------------------------------------------------------------------ grafik: yükseklik + şarj
  function renderChart(plan) {
    const r = R.route, fc = R.fc, cap = R.p.capacityKwh, L0 = r.lengthKm;
    const W = 380, H = 190, l = 30, rt = 8, t = 8, b = 22, pw = W - l - rt, ph = H - t - b;
    const x = (km) => l + (km / L0) * pw, y = (soc) => t + ph * (1 - soc / 100);
    const pess = (100 * (1 + FP.MARGIN)) / cap;
    const stops = plan ? plan.stops : [];
    const n = Math.min(400, r.km.length), pts = [];
    for (let k = 0; k <= n; k++) pts.push((k / n) * L0);
    stops.forEach((s) => pts.push(s.station.routeKm - 1e-6, s.station.routeKm + 1e-6));
    pts.sort((a, c) => a - c);
    // kötümser: planın kendi değerleri (durakta varış → ayrılış); beklenen: aynı şarj miktarı, beklenen tüketimle
    const socAt = (km, pessimistic) => {
      const rate = pessimistic ? pess : 100 / cap;
      let soc = S.soc0 - (pessimistic ? FP.SOC_MARGIN : 0), from = 0;
      for (const s of stops) {
        if (s.station.routeKm > km) break;
        soc -= rate * (fc.kwhTo(s.station.routeKm) - fc.kwhTo(from));
        soc = pessimistic ? s.departSoc : soc + (s.departSoc - s.arriveSoc);
        from = s.station.routeKm;
      }
      return soc - rate * (fc.kwhTo(km) - fc.kwhTo(from));
    };
    const line = (f) => pts.map((km, i) => `${i ? "L" : "M"}${x(km).toFixed(1)},${y(Math.max(-10, f(km))).toFixed(1)}`).join("");
    let elev = "";
    if (r.elev) {
      const ev = r.elev.filter((e) => !isNaN(e)), emin = Math.min(...ev), emax = Math.max(...ev, emin + 50);
      const ye = (e) => t + ph - ((e - emin) / (emax - emin)) * ph * 0.45;
      let d = `M${x(0)},${t + ph}`;
      for (let k = 0; k <= n; k++) { const i = Math.round((k / n) * (r.km.length - 1)); const e = isNaN(r.elev[i]) ? emin : r.elev[i]; d += `L${x(r.km[i]).toFixed(1)},${ye(e).toFixed(1)}`; }
      d += `L${x(L0)},${t + ph}Z`;
      elev = `<path d="${d}" fill="var(--elev)" opacity=".8"/><text x="${l + 3}" y="${t + ph - 3}">${nf(emin)}–${nf(emax)} m</text>`;
    }
    const grid = [0, 25, 50, 75, 100].map((v) => `<line x1="${l}" x2="${W - rt}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${l - 4}" y="${y(v) + 3}" text-anchor="end">%${v}</text>`).join("");
    const step = L0 > 300 ? 100 : L0 > 120 ? 50 : L0 > 40 ? 20 : 5;
    let xt = ""; for (let k = 0; k <= L0; k += step) xt += `<text x="${x(k)}" y="${H - 6}" text-anchor="middle">${k}</text>`;
    const stopMarks = stops.map((s, k) => `<line x1="${x(s.station.routeKm)}" x2="${x(s.station.routeKm)}" y1="${t}" y2="${t + ph}" stroke="var(--accent)" stroke-dasharray="2 3"/>
      <circle cx="${x(s.station.routeKm)}" cy="${t + 8}" r="7" fill="var(--accent)"/><text x="${x(s.station.routeKm)}" y="${t + 11}" text-anchor="middle" style="fill:#fff;font-weight:700">${k + 1}</text>`).join("");
    $("chart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Rota boyunca yükseklik ve şarj">
      ${grid}${elev}
      <line x1="${l}" x2="${W - rt}" y1="${y(S.thr)}" y2="${y(S.thr)}" stroke="var(--thr)" stroke-width="1.5" stroke-dasharray="5 4"/>
      ${stopMarks}
      <path d="${line((km) => socAt(km, true))}" fill="none" stroke="var(--soc)" stroke-width="2" opacity=".45"/>
      <path d="${line((km) => socAt(km, false))}" fill="none" stroke="var(--soc)" stroke-width="2.5"/>
      ${xt}<text x="${W - rt}" y="${H - 6}" text-anchor="end" style="font-weight:600">km</text></svg>`;
  }

  // ------------------------------------------------------------------ istasyon haritası
  const ST = { raw: null, items: [], kind: "all", minKw: 0, center: null };
  document.querySelectorAll("#kind-chips .chip").forEach((c) => c.addEventListener("click", () => {
    ST.kind = c.dataset.kind; document.querySelectorAll("#kind-chips .chip").forEach((x) => x.classList.toggle("active", x === c)); renderStations();
  }));
  document.querySelectorAll("#kw-chips .chip").forEach((c) => c.addEventListener("click", () => {
    ST.minKw = +c.dataset.kw; document.querySelectorAll("#kw-chips .chip").forEach((x) => x.classList.toggle("active", x === c)); renderStations();
  }));
  $("search-area").addEventListener("click", searchArea);

  async function searchArea() {
    const c = map.getCenter();
    const radiusKm = Math.min(50, Math.max(5, map.distance(c, L.latLng(c.lat, map.getBounds().getEast())) / 1000));
    const btn = $("search-area");
    btn.disabled = true;
    $("st-status").classList.remove("err");
    $("st-status").textContent = `Çevredeki ${nf(radiusKm)} km aranıyor (OpenStreetMap${ocmKey() ? " + Open Charge Map" : ""})… OSM yanıtı 10–60 sn sürebilir.`;
    try {
      let osm = null, ocm = [];
      try { osm = Sources.parseOsm(await Services.stationsAround(c.lat, c.lng, Math.round(radiusKm * 1000))); } catch (e) { osm = null; }
      if (ocmKey()) { try { ocm = Sources.parseOcm(await Services.ocmAround(c.lat, c.lng, radiusKm, ocmKey())); } catch (e) { ocm = []; } }
      if (!osm && !ocm.length) throw new Error("İstasyonlar alınamadı (Overpass meşgul olabilir, biraz sonra tekrar dene).");
      ST.raw = Sources.merge(ocm, osm || []);
      ST.center = c; ST.radiusKm = radiusKm;
      ST.items = Explorer.enrich(ST.raw, OPS, c.lat, c.lng);
      $("st-status").textContent = `${ST.raw.length} istasyon (${[osm ? "OSM" : null, ocm.length ? "OCM" : null].filter(Boolean).join(" + ")})` + (ocmKey() ? "" : " · OCM anahtarı yok");
      renderStations();
    } catch (e) { $("st-status").textContent = e.message; $("st-status").classList.add("err"); }
    finally { btn.disabled = false; }
  }

  function renderStations() {
    stationLayer.clearLayers(); ST.hl = null;
    if (!ST.raw) return;
    const items = Explorer.apply(ST.items, { kind: ST.kind, minKw: ST.minKw, excludeTesla: S.stTesla });
    items.slice(0, 400).forEach((it) => {
      const s = it.station;
      L.circleMarker([s.lat, s.lon], { renderer: canvas, radius: s.dc ? 7 : 5, color: "#fff", weight: 1.5, fillColor: s.dc ? "#B4481B" : "#1F65BD", fillOpacity: 0.95 })
        .on("click", () => showDetail(it)).addTo(stationLayer);
    });
    $("st-count").textContent = `En yakın istasyonlar (${items.length} sonuç)`;
    $("st-list").innerHTML = items.slice(0, 20).map((it, i) => {
      const s = it.station;
      return `<li data-i="${i}"><span class="dot ${s.dc ? "dc" : "ac"}"></span><div><div class="nm">${esc(s.name || s.isletmeci || s.operator || "Şarj istasyonu")}</div>
        <div class="sub">${esc(s.isletmeci || s.operator || "işletmeci bilinmiyor")} · ${s.dc ? "DC" : "AC"} ${Explorer.powerText(s)}${it.price != null ? ` · ${nf(it.price, 2)} TL` : ""}</div></div>
        <span class="km">${nf(it.distanceKm, 1)} km</span></li>`;
    }).join("") || `<li style="cursor:default"><span></span><span class="muted">Bu filtrelerle istasyon yok.</span><span></span></li>`;
    $("st-list").querySelectorAll("li[data-i]").forEach((li) => li.addEventListener("click", () => showDetail(items[+li.dataset.i], true)));
  }

  function showDetail(it, pan) {
    const s = it.station, box = $("st-detail");
    const name = s.name || s.isletmeci || s.operator || "Şarj istasyonu";
    box.hidden = false;
    box.innerHTML = `<h3>${esc(name)}</h3>
      <dl class="kv">
        <dt>İşletmeci</dt><dd>${esc(s.isletmeci || s.operator || "bilinmiyor")}</dd>
        <dt>Tür</dt><dd>${s.dc ? "Hızlı (DC)" : "AC"} · ${Explorer.powerText(s)}</dd>
        <dt>Tesisteki soket</dt><dd>${isNaN(s.plugs) ? "bilinmiyor" : nf(s.plugs)}${it.sitePlugs ? ` (tesiste toplam ~${nf(it.sitePlugs)})` : ""}</dd>
        <dt>Fiyat</dt><dd>${it.price != null ? `${nf(it.price, 2)} TL/kWh${it.priceKnown ? "" : " (tahmini, ortanca)"}` : "bilinmiyor"}</dd>
        ${s.dc ? `<dt>Bekleme</dt><dd>~${nf(it.waitMin, 1)} dk (Erlang C, doluluk %25)</dd>` : ""}
        <dt>Uzaklık</dt><dd>${nf(it.distanceKm, 1)} km (kuş uçuşu)</dd>
        <dt>Kaynak</dt><dd>${esc(it.source)} · ${esc(s.id)}</dd>
      </dl>
      <div class="row"><button class="primary-btn" id="goto">Buraya git</button>
      <button class="ghost-btn" id="osm-link" title="Haritada konum">↗</button></div>`;
    $("goto").addEventListener("click", () => {
      $("to").value = `${name} @${s.lat.toFixed(5)},${s.lon.toFixed(5)}`; picked.to = { lat: s.lat, lon: s.lon, name };
      showTab("plan"); status("Varış istasyon olarak ayarlandı: “Rotayı planla”ya bas.");
    });
    $("osm-link").addEventListener("click", () => window.open(`https://www.openstreetmap.org/?mlat=${s.lat}&mlon=${s.lon}#map=17/${s.lat}/${s.lon}`, "_blank", "noopener"));
    if (ST.hl) stationLayer.removeLayer(ST.hl);
    ST.hl = L.circleMarker([s.lat, s.lon], { radius: 13, color: s.dc ? "#B4481B" : "#1F65BD", weight: 3, fill: false }).addTo(stationLayer);
    if (pan) map.panTo([s.lat, s.lon]);
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  // test ve hata ayıklama için
  window.EVAPP = { R, S, ST, compute, plan, map };
})();
