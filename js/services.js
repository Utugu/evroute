// Ücretsiz, anahtarsız servisler (Android trip/RouteBuilder, StationSource, Weather karşılıkları).
// Tarayıcıdan doğrudan çağrılır (CORS): Nominatim, OSRM demo, Open-Meteo (hava + yükseklik), Overpass.
// Farklar: OpenTopoData ve overpass.openstreetmap.fr tarayıcıya CORS izni vermiyor; web'de yükseklik Open-Meteo
// Elevation'dan (Copernicus GLO-90, 90 m) gelir, uygulamada EU-DEM 25 m.
(function () {
  const EV = window.EV;
  const { Route, Weather, FP, Pricing } = EV;
  // Tarayıcıdan denendi (Aralık 2026): mail.ru ~15 sn yanıt veriyor; overpass-api.de yoğunken dakikalarca bekletebiliyor;
  // overpass.openstreetmap.fr CORS izni vermiyor (yine de son çare olarak listede).
  const OVERPASS = ["https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass-api.de/api/interpreter",
    "https://overpass.openstreetmap.fr/api/interpreter"];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const f5 = (x) => x.toFixed(5);

  async function getJson(url, opt = {}, timeoutMs = 60000) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeoutMs);
    let r;
    try { r = await fetch(url, Object.assign({ signal: ctl.signal }, opt)); }
    catch (e) { throw ctl.signal.aborted ? new Error("zaman aşımı") : e; }
    finally { clearTimeout(timer); }
    if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
    return r.json();
  }

  /** Overpass: sunucuları sırayla dener; zaman aşımında 200 + "remark" döner → hata sayılır. */
  async function overpass(q) {
    let last;
    for (const url of OVERPASS) {
      try {
        const js = await getJson(url, { method: "POST", body: new URLSearchParams({ data: q }) }, 120000);
        if (String(js.remark || "").toLowerCase().includes("error")) throw new Error(String(js.remark).slice(0, 120));
        return js.elements;
      } catch (e) { last = e; }
    }
    throw last || new Error("Overpass yanıt vermedi");
  }

  const Services = {
    async geocode(query) {
      const c = Route.parseCoord(query);
      if (c) return c;
      const arr = await getJson("https://nominatim.openstreetmap.org/search?format=json&limit=1&accept-language=tr&q=" + encodeURIComponent(query));
      if (!arr.length) return null;
      return { lat: Number(arr[0].lat), lon: Number(arr[0].lon), name: arr[0].display_name };
    },

    /** Yazarken öneri (Nominatim, en çok 5). */
    async suggest(query) {
      if (Route.parseCoord(query) || query.trim().length < 3) return [];
      const arr = await getJson("https://nominatim.openstreetmap.org/search?format=json&limit=5&accept-language=tr&q=" + encodeURIComponent(query));
      return arr.map((o) => ({ lat: Number(o.lat), lon: Number(o.lon), name: o.display_name }));
    },

    /** Başlangıç noktasının il/ilçe adları (karşı yön filtresi için). */
    async originNames(lat, lon) {
      const js = await getJson(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=10&lat=${lat}&lon=${lon}`);
      const a = js.address || {};
      const out = new Set();
      for (const k of ["province", "state", "city", "town", "county"]) {
        if (!a[k]) continue;
        for (const w of Pricing.norm(a[k]).split(" ")) if (w.length > 2 && w !== "ili") out.add(w);
      }
      return { names: out, label: js.display_name || "" };
    },

    async osrm(a, b) {
      const js = await getJson(`https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}` +
        "?overview=full&geometries=geojson&annotations=distance,speed");
      if (js.code !== "Ok" || !js.routes.length) throw new Error("Rota bulunamadı");
      const r = js.routes[0], coords = r.geometry.coordinates;
      const segM = [], segSpeed = [];
      for (const l of r.legs) { segM.push(...l.annotation.distance); segSpeed.push(...l.annotation.speed); }
      return { lat: coords.map((c) => c[1]), lon: coords.map((c) => c[0]), segM, segSpeed, durationS: r.duration };
    },

    /**
     * Yükseklik (m). Open-Meteo dakikada ~600, saatte ~5000 konuma izin veriyor: uzun rotada en çok MAX_ELEV_POINTS nokta
     * istenir (424 km'de her 600 m), aradakiler doğrusal doldurulur. DEM zaten 90 m ve eğim 500 m'de yumuşatılıyor.
     * 100'erli istekler, saniyede en çok 1; 429'da (dakika sınırı) bekleyip tekrar dener.
     */
    MAX_ELEV_POINTS: 800,
    async elevations(lat, lon, onProgress) {
      const every = Math.max(1, Math.ceil(lat.length / Services.MAX_ELEV_POINTS));
      const sample = [];
      for (let i = 0; i < lat.length; i += every) sample.push(i);
      if (sample[sample.length - 1] !== lat.length - 1) sample.push(lat.length - 1);
      const out = new Array(lat.length).fill(NaN);
      const n = Math.ceil(sample.length / 100);
      for (let b = 0; b < n; b++) {
        const part = sample.slice(b * 100, b * 100 + 100);
        const la = part.map((i) => f5(lat[i])), lo = part.map((i) => f5(lon[i]));
        const url = `https://api.open-meteo.com/v1/elevation?latitude=${la.join(",")}&longitude=${lo.join(",")}`;
        let js;
        for (let attempt = 0; ; attempt++) {
          try { js = await getJson(url); break; }
          catch (e) {
            if (e.status !== 429 || attempt >= 8) throw e;
            for (let w = 20; w > 0; w--) { onProgress && onProgress(b, n, `servis dakika sınırı, ${w} sn`); await sleep(1000); }
          }
        }
        js.elevation.forEach((e, k) => { if (e != null && !isNaN(e)) out[part[k]] = e; });
        onProgress && onProgress(b + 1, n);
        if (b + 1 < n) await sleep(1100);
      }
      // örneklenmeyen noktalar: komşu örnekler arasında doğrusal
      const known = [];
      out.forEach((e, i) => { if (!isNaN(e)) known.push(i); });
      if (known.length) for (let i = 0; i < out.length; i++) {
        if (!isNaN(out[i])) continue;
        const j = EV.searchLeft(known, i);
        if (j === 0) out[i] = out[known[0]];
        else if (j >= known.length) out[i] = out[known[known.length - 1]];
        else { const a = known[j - 1], c = known[j]; out[i] = out[a] + ((i - a) / (c - a)) * (out[c] - out[a]); }
      }
      return out;
    },

    /** Rota boyunca tünel/köprü etiketli yollar (rota 300 m'lik noktalı çizgi, 25 m). */
    async structures(lat, lon) {
      const pts = [];
      for (let i = 0; i < lat.length; i++) if (i % 3 === 0 || i === lat.length - 1) pts.push(f5(lat[i]) + "," + f5(lon[i]));
      const hw = '["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|motorway_link|' +
        'trunk_link|primary_link|secondary_link|tertiary_link)$"]';
      const c = pts.join(",");
      return overpass(`[out:json][timeout:170];(way${hw}["tunnel"]["tunnel"!="no"](around:25,${c});` +
        `way${hw}["bridge"]["bridge"!="no"](around:25,${c}););out tags geom;`);
    },

    /** Rotanın ~1 km'lik noktalarına radiusM yakınlıktaki OSM şarj istasyonları (ham). */
    async stationsAlong(route, radiusM = 5000) {
      const pts = [];
      for (let i = 0; i < route.lat.length; i += 10) pts.push(f5(route.lat[i]) + "," + f5(route.lon[i]));
      return overpass(`[out:json][timeout:170];nwr["amenity"="charging_station"](around:${radiusM},${pts.join(",")});out center tags;`);
    },

    async stationsAround(lat, lon, radiusM) {
      return overpass(`[out:json][timeout:90];nwr["amenity"="charging_station"](around:${radiusM},${f5(lat)},${f5(lon)});out center tags;`);
    },

    /** Open Charge Map: yalnız kullanıcının kendi anahtarıyla (tarayıcıda saklanır, yalnız openchargemap.io'ya gider). */
    async ocmBox(route, apiKey, margin = 0.05) {
      const la = route.lat, lo = route.lon;
      const box = `(${Math.max(...la) + margin},${Math.min(...lo) - margin}),(${Math.min(...la) - margin},${Math.max(...lo) + margin})`;
      return getJson("https://api.openchargemap.io/v3/poi/?output=json&maxresults=5000&compact=false&verbose=false&boundingbox=" +
        encodeURIComponent(box), { headers: { "X-API-Key": apiKey } });
    },

    async ocmAround(lat, lon, radiusKm, apiKey) {
      return getJson(`https://api.openchargemap.io/v3/poi/?output=json&maxresults=1000&compact=false&verbose=false&distanceunit=KM` +
        `&latitude=${f5(lat)}&longitude=${f5(lon)}&distance=${radiusKm.toFixed(1)}`, { headers: { "X-API-Key": apiKey } });
    },

    async currentTemp(lat, lon) {
      const js = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&current=temperature_2m`);
      return js.current.temperature_2m;
    },

    /** Rotanın her 25 km'sinde saatlik tahmin (2 gün), tek istek. */
    async routeHourly(route) {
      const idx = Weather.sampleIndices(route);
      const js = await getJson("https://api.open-meteo.com/v1/forecast?latitude=" + idx.map((i) => route.lat[i].toFixed(4)).join(",") +
        "&longitude=" + idx.map((i) => route.lon[i].toFixed(4)).join(",") + "&hourly=temperature_2m&forecast_days=2&timeformat=unixtime&timezone=GMT");
      const items = Array.isArray(js) ? js : [js];
      return { idx, hourly: items.map((o) => ({ time: o.hourly.time, temp: o.hourly.temperature_2m.map((v) => (v == null ? NaN : v)) })) };
    },

    /**
     * Rotanın tamamı: arama → OSRM → 100 m ızgara → yükseklik → tünel/köprü → eğim (RouteBuilder.build).
     * status(metin) ilerlemeyi bildirir. Sonuç: { route, dest, osrm, structurePoints, elevOk }.
     */
    async buildRoute(from, to, status) {
      status("Rota alınıyor (OSRM)…");
      const o = await Services.osrm(from, to);
      const g = Route.grid(o);
      const km = g.lat.map((_, i) => i * FP.STEP_KM);
      let grade = new Array(km.length).fill(0), elev = null, structurePoints = 0, elevOk = true;
      try {
        elev = await Services.elevations(g.lat, g.lon, (b, n, note) => status(`Yükseklik alınıyor: ${b} / ${n}${note ? " (" + note + ")" : ""}`));
        status("Tünel ve köprüler alınıyor (OSM)…");
        try {
          const mask = Route.structureMask(g.lat, g.lon, await Services.structures(g.lat, g.lon));
          elev = Route.applyStructures(elev, mask);
          structurePoints = mask.filter(Boolean).length;
        } catch (e) { structurePoints = -1; }
        grade = Route.grades(elev);
      } catch (e) { elevOk = false; status("Yükseklik alınamadı, eğimsiz devam"); }
      const route = EV.routeProfile(km, g.lim, grade, g.lat, g.lon);
      route.elev = elev;
      return { route, osrm: o, structurePoints, elevOk };
    },
  };

  EV.Services = Services;
})();
