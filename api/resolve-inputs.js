import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function makeCacheKey(prefix, value) {
  const normalized = `${prefix}:${value.trim().toLowerCase()}`;
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function extractCoordsFromText(text) {
  // Pola 1: @lat,lng di URL Google Maps
  let match = text.match(/@(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/);
  if (match) {
    return { lat: parseFloat(match[1]), lng: parseFloat(match[2]) };
  }

  // Pola 2: ?q=lat,lng atau query=lat,lng atau ll=lat,lng
  match = text.match(/[?&](?:q|query|ll)=(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/);
  if (match) {
    return { lat: parseFloat(match[1]), lng: parseFloat(match[2]) };
  }

  // Pola 3: !3dLAT!4dLNG di URL Google Maps
  match = text.match(/!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/);
  if (match) {
    return { lat: parseFloat(match[1]), lng: parseFloat(match[2]) };
  }

  // Pola 4: Koordinat angka langsung (-7.795580, 110.369490)
  match = text.match(/(?:^|[^\d.-])(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})(?:[^\d.-]|$)/);
  if (match) {
    const lat = parseFloat(match[1]);
    const lng = parseFloat(match[2]);
    if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      return { lat, lng };
    }
  }

  return null;
}

function splitLabelAndLocation(line) {
  const urlMatch = line.match(/https?:\/\/[^\s]+/i);
  const url = urlMatch ? urlMatch[0] : null;

  let label = null;
  let locationPart = line;

  if (url) {
    const beforeUrl = line.slice(0, urlMatch.index).replace(/[-–—:|]+$/, '').trim();
    const afterUrl = line.slice(urlMatch.index + url.length).replace(/^[-–—:|]+/, '').trim();
    label = beforeUrl || afterUrl || null;
    locationPart = url;
  } else if (line.includes(' - ')) {
    const parts = line.split(' - ');
    // Jika bagian depan bukan koordinat, jadikan label
    if (!extractCoordsFromText(parts[0])) {
      label = parts[0].trim() || null;
      locationPart = parts.slice(1).join(' - ').trim();
    }
  }

  return { label, locationPart, url };
}

async function resolveShortUrl(shortUrl) {
  const cacheKey = makeCacheKey('short_url', shortUrl);

  const { data: cached } = await supabaseAdmin
    .from('geocode_cache')
    .select('lat, lng, formatted_address')
    .eq('cache_key', cacheKey)
    .gt('expires_at', new Date().toISOString())
    .maybeSingle();

  if (cached) {
    return { lat: cached.lat, lng: cached.lng, formatted_address: cached.formatted_address };
  }

  const response = await fetch(shortUrl, {
    method: 'GET',
    redirect: 'follow',
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; RuteMultiStop/1.0)'
    }
  });

  const finalUrl = response.url || shortUrl;
  let coords = extractCoordsFromText(finalUrl);

  // Kadang koordinat ada di body HTML redirect Google Maps
  if (!coords) {
    const html = await response.text();
    coords = extractCoordsFromText(html);
  }

  if (!coords) {
    return null;
  }

  await supabaseAdmin.from('geocode_cache').upsert({
    cache_key: cacheKey,
    resolved_type: 'short_url',
    lat: coords.lat,
    lng: coords.lng,
    formatted_address: finalUrl,
    expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
  });

  return { lat: coords.lat, lng: coords.lng, formatted_address: finalUrl };
}

async function geocodeAddress(address) {
  const cacheKey = makeCacheKey('address', address);

  const { data: cached } = await supabaseAdmin
    .from('geocode_cache')
    .select('lat, lng, formatted_address')
    .eq('cache_key', cacheKey)
    .gt('expires_at', new Date().toISOString())
    .maybeSingle();

  if (cached) {
    return { lat: cached.lat, lng: cached.lng, formatted_address: cached.formatted_address };
  }

  // Opsi 1: Google Geocoding API (jika GEOCODING_API_KEY diisi)
  if (process.env.GOOGLE_MAPS_API_KEY) {
    const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
    url.searchParams.set('address', address);
    url.searchParams.set('region', 'id');
    url.searchParams.set('key', process.env.GOOGLE_MAPS_API_KEY);

    const res = await fetch(url.toString());
    const json = await res.json();
    const first = json?.results?.[0];

    if (first?.geometry?.location) {
      const result = {
        lat: first.geometry.location.lat,
        lng: first.geometry.location.lng,
        formatted_address: first.formatted_address
      };
      await supabaseAdmin.from('geocode_cache').upsert({
        cache_key: cacheKey,
        resolved_type: 'address',
        lat: result.lat,
        lng: result.lng,
        formatted_address: result.formatted_address,
        expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
      });
      return result;
    }
  }

  // Opsi 2 (Fallback gratis): OpenStreetMap Nominatim
  const nomUrl = new URL('https://nominatim.openstreetmap.org/search');
  nomUrl.searchParams.set('q', address);
  nomUrl.searchParams.set('format', 'json');
  nomUrl.searchParams.set('countrycodes', 'id');
  nomUrl.searchParams.set('limit', '1');

  const nomRes = await fetch(nomUrl.toString(), {
    headers: { 'User-Agent': 'RuteMultiStopApp/1.0' }
  });
  const nomData = await nomRes.json();
  const top = nomData?.[0];

  if (!top) return null;

  const result = {
    lat: parseFloat(top.lat),
    lng: parseFloat(top.lon),
    formatted_address: top.display_name
  };

  await supabaseAdmin.from('geocode_cache').upsert({
    cache_key: cacheKey,
    resolved_type: 'address',
    lat: result.lat,
    lng: result.lng,
    formatted_address: result.formatted_address,
    expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
  });

  return result;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { rawText, lines } = req.body || {};
    const inputLines = Array.isArray(lines)
      ? lines
      : String(rawText || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);

    if (inputLines.length === 0) {
      return res.status(400).json({ error: 'Tidak ada baris alamat atau share loc yang dikirim.' });
    }

    const items = [];

    for (const rawInput of inputLines) {
      const { label, locationPart, url } = splitLabelAndLocation(rawInput);

      // 1. Cek koordinat langsung pada baris atau URL panjang
      const directCoords = extractCoordsFromText(url || locationPart || rawInput);
      if (directCoords) {
        items.push({
          label,
          raw_input: rawInput,
          input_type: url ? 'long_url' : 'coords',
          lat: directCoords.lat,
          lng: directCoords.lng,
          is_verified: true,
          resolved_address: null,
          error: null
        });
        continue;
      }

      // 2. Cek short link share loc (maps.app.goo.gl / goo.gl/maps)
      if (url && /(?:maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs)/i.test(url)) {
        const resolved = await resolveShortUrl(url);
        if (resolved) {
          items.push({
            label,
            raw_input: rawInput,
            input_type: 'short_url',
            lat: resolved.lat,
            lng: resolved.lng,
            is_verified: true,
            resolved_address: resolved.formatted_address,
            error: null
          });
        } else {
          items.push({
            label,
            raw_input: rawInput,
            input_type: 'short_url',
            lat: null,
            lng: null,
            is_verified: false,
            resolved_address: null,
            error: 'Gagal mengekstrak koordinat dari short link.'
          });
        }
        continue;
      }

      // 3. Alamat teks biasa
      const geocoded = await geocodeAddress(locationPart);
      if (geocoded) {
        items.push({
          label,
          raw_input: rawInput,
          input_type: 'address',
          lat: geocoded.lat,
          lng: geocoded.lng,
          is_verified: false, // perlu dicek pin-nya karena berasal dari teks alamat
          resolved_address: geocoded.formatted_address,
          error: null
        });
      } else {
        items.push({
          label,
          raw_input: rawInput,
          input_type: 'address',
          lat: null,
          lng: null,
          is_verified: false,
          resolved_address: null,
          error: 'Alamat tidak ditemukan.'
        });
      }
    }

    return res.status(200).json({ items });
  } catch (err) {
    console.error('resolve-inputs error:', err);
    return res.status(500).json({ error: 'Terjadi kesalahan saat memproses input.' });
  }
}