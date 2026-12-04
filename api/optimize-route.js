import { createClient } from '@supabase/supabase-js';

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function haversineMeters(a, b) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function buildFallbackMatrix(points, vehicleMode, avoidNarrowRoads) {
  const n = points.length;
  // Kecepatan rata-rata konservatif (m/s) di area perkotaan/campuran
  const baseSpeed = vehicleMode === 'motor' ? 9.5 : avoidNarrowRoads ? 8.5 : 9.0;
  const roadFactor = vehicleMode === 'motor' ? 1.25 : avoidNarrowRoads ? 1.4 : 1.32;

  const distances = Array.from({ length: n }, () => Array(n).fill(0));
  const durations = Array.from({ length: n }, () => Array(n).fill(0));

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const dist = Math.round(haversineMeters(points[i], points[j]) * roadFactor);
      // Penalti kecil saat mobil menghindari gang sempit karena sering memutar ke jalan utama
      const penalty = vehicleMode === 'mobil' && avoidNarrowRoads ? 1.12 : 1.0;
      const dur = Math.round((dist / baseSpeed) * penalty);
      distances[i][j] = dist;
      durations[i][j] = dur;
    }
  }

  return { distances, durations, source: 'fallback_haversine' };
}

async function fetchOsrmTable(points, vehicleMode, avoidNarrowRoads) {
  // Catatan: OSRM publik umumnya memakai profil 'driving'.
  // Untuk 'motor', kecepatan efektif biasanya sedikit lebih lincah di kemacetan/jalan kecil.
  const coordsParam = points.map((p) => `${p.lng},${p.lat}`).join(';');
  const baseUrl = process.env.OSRM_BASE_URL || 'https://router.project-osrm.org';
  const url = `${baseUrl}/table/v1/driving/${coordsParam}?annotations=distance,duration`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`OSRM status ${res.status}`);
    const data = await res.json();
    if (data.code !== 'Ok' || !data.distances || !data.durations) {
      throw new Error('OSRM invalid response');
    }

    const n = points.length;
    const distances = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (__, j) => Math.round(data.distances[i][j] || 0))
    );

    const durations = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (__, j) => {
        const rawDur = data.durations[i][j] || 0;
        if (i === j) return 0;
        if (vehicleMode === 'motor') {
          return Math.round(rawDur * 0.88);
        }
        // Saat mode mobil & hindari gang kecil aktif, beri sedikit penalti waktu
        // agar rute lebih memprioritaskan jalur yang lebih lancar/utama
        return Math.round(rawDur * (avoidNarrowRoads ? 1.1 : 1.0));
      })
    );

    return { distances, durations, source: 'osrm' };
  } catch {
    clearTimeout(timer);
    return buildFallbackMatrix(points, vehicleMode, avoidNarrowRoads);
  }
}

// Optimasi urutan mulai dari index 0 (titik awal) mengunjungi 1..n-1 tanpa kembali ke 0
function solveRouteOrder(n, costMatrix) {
  if (n <= 1) return [];

  // 1. Nearest Neighbor dari titik 0
  const visited = new Array(n).fill(false);
  visited[0] = true;
  const order = [];
  let current = 0;

  for (let step = 0; step < n - 1; step++) {
    let bestNext = -1;
    let bestCost = Infinity;
    for (let next = 1; next < n; next++) {
      if (!visited[next] && costMatrix[current][next] < bestCost) {
        bestCost = costMatrix[current][next];
        bestNext = next;
      }
    }
    visited[bestNext] = true;
    order.push(bestNext);
    current = bestNext;
  }

  // Hitung total biaya rute (0 -> order[0] -> order[1] -> ...)
  const routeCost = (seq) => {
    let sum = 0;
    let prev = 0;
    for (const idx of seq) {
      sum += costMatrix[prev][idx];
      prev = idx;
    }
    return sum;
  };

  // 2. Perbaikan 2-opt untuk menghilangkan persilangan rute / bolak-balik
  let improved = true;
  let bestSeq = [...order];
  let bestTotal = routeCost(bestSeq);

  while (improved) {
    improved = false;
    for (let i = 0; i < bestSeq.length - 1; i++) {
      for (let j = i + 1; j < bestSeq.length; j++) {
        const candidate = [
          ...bestSeq.slice(0, i),
          ...bestSeq.slice(i, j + 1).reverse(),
          ...bestSeq.slice(j + 1)
        ];
        const candidateCost = routeCost(candidate);
        if (candidateCost < bestTotal) {
          bestTotal = candidateCost;
          bestSeq = candidate;
          improved = true;
        }
      }
    }
  }

  return bestSeq;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const {
      sessionId = null,
      start,
      vehicleMode = 'motor',
      avoidNarrowRoads = true,
      stops = []
    } = req.body || {};

    if (
      !start ||
      typeof start.lat !== 'number' ||
      typeof start.lng !== 'number' ||
      Number.isNaN(start.lat) ||
      Number.isNaN(start.lng)
    ) {
      return res.status(400).json({ error: 'Titik awal (start.lat dan start.lng) wajib diisi.' });
    }

    const activeStops = (Array.isArray(stops) ? stops : []).filter(
      (s) =>
        !s.is_completed &&
        typeof s.lat === 'number' &&
        typeof s.lng === 'number' &&
        !Number.isNaN(s.lat) &&
        !Number.isNaN(s.lng)
    );

    if (activeStops.length === 0) {
      return res.status(400).json({ error: 'Tidak ada titik tujuan aktif untuk diurutkan.' });
    }

    // Index 0 = titik awal fleksibel; Index 1..N = stop aktif
    const points = [
      { lat: start.lat, lng: start.lng },
      ...activeStops.map((s) => ({ lat: s.lat, lng: s.lng }))
    ];

    const { distances, durations, source } = await fetchOsrmTable(
      points,
      vehicleMode,
      Boolean(avoidNarrowRoads)
    );

    // Gunakan durasi sebagai biaya utama agar urutan memperhitungkan waktu tempuh jalan
    const orderedPointIndices = solveRouteOrder(points.length, durations);

    let prevPointIdx = 0;
    let totalDistanceMeters = 0;
    let totalDurationSeconds = 0;

    const optimizedStops = orderedPointIndices.map((ptIdx, idx) => {
      const stopItem = activeStops[ptIdx - 1];
      const legDistance = distances[prevPointIdx][ptIdx] || 0;
      const legDuration = durations[prevPointIdx][ptIdx] || 0;

      totalDistanceMeters += legDistance;
      totalDurationSeconds += legDuration;
      prevPointIdx = ptIdx;

      return {
        ...stopItem,
        stop_order: idx + 1,
        leg_distance_meters: legDistance,
        leg_duration_seconds: legDuration
      };
    });

    // Simpan hasil ke Supabase jika sessionId diberikan
    if (sessionId) {
      await supabaseAdmin
        .from('route_sessions')
        .update({
          start_label: start.label || 'Lokasi Saya Sekarang',
          start_lat: start.lat,
          start_lng: start.lng,
          vehicle_mode: vehicleMode,
          avoid_narrow_roads: Boolean(avoidNarrowRoads),
          total_distance_meters: totalDistanceMeters,
          total_duration_seconds: totalDurationSeconds,
          status: 'active',
          updated_at: new Date().toISOString()
        })
        .eq('id', sessionId);

      for (const st of optimizedStops) {
        if (st.id) {
          await supabaseAdmin
            .from('route_stops')
            .update({
              stop_order: st.stop_order,
              leg_distance_meters: st.leg_distance_meters,
              leg_duration_seconds: st.leg_duration_seconds
            })
            .eq('id', st.id);
        }
      }
    }

    return res.status(200).json({
      start,
      vehicleMode,
      avoidNarrowRoads: Boolean(avoidNarrowRoads),
      routingSource: source,
      totalDistanceMeters,
      totalDurationSeconds,
      stops: optimizedStops
    });
  } catch (err) {
    console.error('optimize-route error:', err);
    return res.status(500).json({ error: 'Gagal menghitung urutan rute.' });
  }
}