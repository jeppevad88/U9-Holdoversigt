import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

const FEEDS = [
  { teamId: "hold1", label: "Hjallerup 1", url: "https://ical.danskhaandbold.dk/Holdkampprogram.ashx?key=52a025ec-01ba-4f7c-95c4-27a198a065bc" },
  { teamId: "hold2", label: "Hjallerup 2", url: "https://ical.danskhaandbold.dk/Holdkampprogram.ashx?key=6af5f0dc-3d15-4263-ba9c-505ec0ee30ff" },
  { teamId: "hold3", label: "Hjallerup 3", url: "https://ical.danskhaandbold.dk/Holdkampprogram.ashx?key=d161d4d6-ad16-48e4-93f8-fad1e4b29e90" },
  { teamId: "hold4", label: "Hjallerup 4", url: "https://ical.danskhaandbold.dk/Holdkampprogram.ashx?key=03eac909-6ce8-47b0-98f8-3a088f9da6ec" },
  { teamId: "hold5", label: "Hjallerup 5", url: "https://ical.danskhaandbold.dk/Holdkampprogram.ashx?key=9dac1c78-7089-4890-8ce9-551285b85238" },
];

function unfold(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const raw = normalized.split("\n");
  const lines: string[] = [];
  for (const line of raw) {
    if (/^[ \t]/.test(line) && lines.length) lines[lines.length - 1] += line.slice(1);
    else lines.push(line);
  }
  return lines;
}

function unescapeIcal(value: string): string {
  return value.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

function prop(line: string, name: string): string | null {
  const upper = line.toUpperCase();
  const prefix = name.toUpperCase();
  if (!upper.startsWith(prefix + ";") && !upper.startsWith(prefix + ":")) return null;
  const idx = line.indexOf(":");
  return idx >= 0 ? line.slice(idx + 1) : null;
}

function param(line: string, name: string): string | null {
  const upper = line.toUpperCase();
  const needle = ";" + name.toUpperCase() + "=";
  const start = upper.indexOf(needle);
  if (start < 0) return null;
  const after = start + needle.length;
  const end = line.indexOf(";", after);
  const colon = line.indexOf(":", after);
  const stop = [end, colon].filter(x => x >= 0).sort((a,b)=>a-b)[0] ?? line.length;
  return line.slice(after, stop);
}

function parseIcalDate(raw: string | null, tzid: string | null = null): { date: string; time: string; sortTs: number; dateOnly: boolean } | null {
  if (!raw) return null;
  const v = raw.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?(Z)?$/);
  if (!m) return null;

  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const hh = m[4] ? Number(m[4]) : 0;
  const mm = m[5] ? Number(m[5]) : 0;
  const ss = m[6] ? Number(m[6]) : 0;
  const dateOnly = !m[4];

  // DanskHåndbold's iCal feed supplies match starts as UTC timestamps (Z).
  // Convert those timestamps to Danish local time. This automatically handles
  // both CET (winter time) and CEST (summer time).
  if (m[8] && m[4]) {
    const utcTs = Date.UTC(y, mo - 1, d, hh, mm, ss);
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Copenhagen",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    }).formatToParts(new Date(utcTs));

    const get = (type: string) => Number(parts.find(p => p.type === type)?.value ?? 0);
    const ly = get("year"), lmo = get("month"), ld = get("day");
    const lhh = get("hour"), lmm = get("minute");
    const isoDate = `${String(ly).padStart(4,"0")}-${String(lmo).padStart(2,"0")}-${String(ld).padStart(2,"0")}`;
    const time = `${String(lhh).padStart(2,"0")}:${String(lmm).padStart(2,"0")}`;
    return { date: isoDate, time, sortTs: utcTs, dateOnly: false };
  }

  // DTSTART without Z is already a local clock time. Keep it unchanged.
  const isoDate = `${y.toString().padStart(4,"0")}-${String(mo).padStart(2,"0")}-${String(d).padStart(2,"0")}`;
  const time = m[4] ? `${String(hh).padStart(2,"0")}:${String(mm).padStart(2,"0")}` : "00:00";
  const sortTs = Date.UTC(y, mo - 1, d, hh, mm, ss);
  return { date: isoDate, time, sortTs, dateOnly };
}
function isoWeekKey(dateIso: string): string {
  const [y,m,d] = dateIso.split("-").map(Number);
  const date = new Date(Date.UTC(y,m-1,d));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(),0,1));
  const week = Math.ceil((((date.getTime()-yearStart.getTime())/86400000)+1)/7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2,"0")}`;
}

function findRound(summary: string, description: string): number | null {
  const text = `${summary}\n${description}`;
  const patterns = [
    /(?:runde|spillerunde|round)\s*[:.#-]?\s*(\d{1,2})/i,
    /\b(\d{1,2})\.\s*(?:runde|spillerunde)\b/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) return Number(m[1]);
  }
  return null;
}

function parseEvent(lines: string[], feed: {teamId:string; label:string}): any | null {
  let uid = "", summary = "", description = "", location = "", dtstart: any = null, round: number|null = null, status = "";
  for (const line of lines) {
    const u = prop(line,"UID"); if (u !== null) uid = unescapeIcal(u.trim());
    const s = prop(line,"SUMMARY"); if (s !== null) summary = unescapeIcal(s.trim());
    const desc = prop(line,"DESCRIPTION"); if (desc !== null) description = unescapeIcal(desc.trim());
    const loc = prop(line,"LOCATION"); if (loc !== null) location = unescapeIcal(loc.trim());
    const ds = prop(line,"DTSTART");
    if (ds !== null) {
      const parsed = parseIcalDate(ds, param(line,"TZID"));
      if (parsed) dtstart = parsed;
    }
    const st = prop(line,"STATUS"); if (st !== null) status = st.trim().toUpperCase();
  }
  if (!dtstart || status === "CANCELLED") return null;
  round = findRound(summary, description);

  const teamNames = [feed.label, feed.label.replace("Hjallerup ","Hjallerup IF "), `Hjallerup IF - ${feed.label.replace("Hjallerup ","")}`];
  const normalizedSummary = summary.replace(/[–—]/g,"-");
  let homeAway: "Hjemme"|"Ude"|"U"|"H" = "Hjemme";
  let opponent = summary || "Ukendt modstander";

  for (const teamName of teamNames) {
    const idx = normalizedSummary.toLowerCase().indexOf(teamName.toLowerCase());
    if (idx >= 0) {
      const before = normalizedSummary.slice(0, idx).replace(/[-:]+\s*$/, "").trim();
      const after = normalizedSummary.slice(idx + teamName.length).replace(/^\s*[-:]+\s*/, "").trim();
      if (before) { homeAway = "Ude"; opponent = before; }
      else if (after) { homeAway = "Hjemme"; opponent = after; }
      break;
    }
  }
  if (opponent === summary) {
    const parts = normalizedSummary.split(/\s+-\s+/);
    if (parts.length >= 2) {
      const left = parts[0].trim(), right = parts.slice(1).join(" - ").trim();
      const hasTeamLeft = teamNames.some(t => left.toLowerCase().includes(t.toLowerCase()));
      const hasTeamRight = teamNames.some(t => right.toLowerCase().includes(t.toLowerCase()));
      if (hasTeamLeft && right) { homeAway = "Hjemme"; opponent = right; }
      else if (hasTeamRight && left) { homeAway = "Ude"; opponent = left; }
    }
  }

  // DanskHåndbold's iCal feed is consistently one hour behind the
  // official Danish match time used on danskhaandbold.dk.  Apply the
  // correction once, centrally, before the match is sent to the website.
  // Keep the correction independent of the browser/server timezone.
  const correctedMinutes = (() => {
    const [hh, mm] = dtstart.time.split(":").map(Number);
    return hh * 60 + mm + 60;
  })();
  const correctedDayOffset = Math.floor(correctedMinutes / 1440);
  const correctedClock = correctedMinutes % 1440;
  if (correctedDayOffset) {
    const d = new Date(`${dtstart.date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + correctedDayOffset);
    dtstart.date = d.toISOString().slice(0, 10);
  }
  dtstart.time = `${String(Math.floor(correctedClock / 60)).padStart(2, "0")}:${String(correctedClock % 60).padStart(2, "0")}`;
  dtstart.sortTs += 60 * 60 * 1000;

  const idBase = uid || `${feed.teamId}-${dtstart.date}-${dtstart.time}-${summary}`;
  const id = idBase.replace(/[^A-Za-z0-9._:-]+/g,"-");
  return {
    id,
    uid: uid || idBase,
    teamId: feed.teamId,
    teamName: feed.label,
    dateISO: dtstart.date,
    date: `${dtstart.date.slice(8,10)}-${dtstart.date.slice(5,7)}-${dtstart.date.slice(0,4)}`,
    time: dtstart.time,
    sortTs: dtstart.sortTs,
    day: new Date(dtstart.sortTs).toLocaleDateString("da-DK", {weekday:"short"}).replace(".","").replace(/^./,c=>c.toUpperCase()),
    opponent,
    homeAway,
    venue: location || "Spillested ikke angivet",
    summary,
    description,
    explicitRound: round,
    weekKey: isoWeekKey(dtstart.date)
  };
}

function parseCalendar(text: string, feed: {teamId:string; label:string}) {
  const lines = unfold(text);
  const events: any[] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (line.trim().toUpperCase() === "BEGIN:VEVENT") { current = []; continue; }
    if (line.trim().toUpperCase() === "END:VEVENT") {
      if (current) { const event = parseEvent(current, feed); if (event) events.push(event); }
      current = null; continue;
    }
    if (current) current.push(line);
  }
  return events;
}

async function fetchFeed(feed: typeof FEEDS[number]) {
  const response = await fetch(feed.url, { headers: { "User-Agent": "Hjallerup-U9-Holdoversigt/1.0" } });
  if (!response.ok) throw new Error(`${feed.label}: HTTP ${response.status}`);
  const text = await response.text();
  return parseCalendar(text, feed);
}


Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const url = new URL(req.url);
    const seasonId = url.searchParams.get("season") || "2027-spring";
    const secretKeys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
    const secretKey = secretKeys["default"] || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!secretKey) throw new Error("Supabase secret key mangler i Edge Function secrets");
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, secretKey);

    const { data: season, error: seasonError } = await admin
      .from("u9_seasons").select("season_id,label,schedule").eq("season_id", seasonId).maybeSingle();
    if (seasonError) throw new Error(`Kunne ikke hente sæson: ${seasonError.message}`);
    if (!season) throw new Error(`Sæsonen ${seasonId} findes ikke`);

    // The closed autumn season is served from its immutable snapshot.
    if (seasonId === "2026-autumn") {
      const matches = Array.isArray(season.schedule) ? season.schedule : [];
      return new Response(JSON.stringify({
        ok: true, seasonId, seasonLabel: season.label, fetchedAt: new Date().toISOString(),
        archivedCount: matches.length, liveCount: 0, errors: [], feeds: [], matches
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const settled = await Promise.allSettled(FEEDS.map(fetchFeed));
    const liveMatches: any[] = [];
    const errors: string[] = [];
    settled.forEach((result, index) => {
      if (result.status === "fulfilled") liveMatches.push(...result.value);
      else errors.push(`${FEEDS[index].label}: ${String(result.reason?.message || result.reason)}`);
    });

    // A feed is a live schedule, not a history store. Only upcoming matches
    // are imported into the new spring season. Previously archived matches
    // stay in the season-specific archive even after DanskHåndbold removes them.
    const seasonStart = "2026-12-27";
    const liveUnique = new Map<string, any>();
    for (const match of liveMatches) {
      if (match.dateISO >= seasonStart) liveUnique.set(match.id, match);
    }
    const rows = [...liveUnique.values()].map(match => ({
      match_id: match.id, team_id: match.teamId, season_id: seasonId, match,
      updated_at: new Date().toISOString()
    }));
    if (rows.length) {
      const { error } = await admin.from("u9_match_archive").upsert(rows, { onConflict: "match_id" });
      if (error) throw new Error(`Kunne ikke gemme kampene i arkivet: ${error.message}`);
    }
    const { data: archivedRows, error: archiveError } = await admin
      .from("u9_match_archive").select("match_id,match").eq("season_id", seasonId);
    if (archiveError) throw new Error(`Kunne ikke hente kamp-arkivet: ${archiveError.message}`);
    const allMatches = new Map<string, any>();
    for (const row of archivedRows || []) allMatches.set(row.match_id, row.match);
    for (const match of liveUnique.values()) allMatches.set(match.id, match);
    const result = [...allMatches.values()].sort((a,b)=>a.sortTs-b.sortTs || a.teamId.localeCompare(b.teamId));
    return new Response(JSON.stringify({
      ok: errors.length === 0, seasonId, seasonLabel: season.label,
      fetchedAt: new Date().toISOString(), errors, archivedCount: result.length,
      liveCount: liveUnique.size, feeds: FEEDS.map(f => ({teamId:f.teamId,label:f.label})), matches: result
    }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (error) {
    return new Response(JSON.stringify({ ok:false, errors:[String(error?.message || error)], matches:[] }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
});
