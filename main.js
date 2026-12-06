// SuuntoPlus Sports App: altitude acclimatization score
//
// The score (0-100) answers "how acclimatized am I to the altitude I'm at
// right now". It is built around one quantity, the acclimatized altitude A:
// the altitude the body is currently adapted to. Everyone is treated as
// adapted up to THRESHOLD (1500 m), and the score is the share of the climb
// from THRESHOLD to the current altitude that A already covers (scaled
// against at least MIN_SPAN, so mild altitudes just above 1500 m don't
// swing between 0 and 100).
//
// Data. The resources documented for sports apps carry no wellness history,
// but the watch's resource tree exposes the nightly sleep summaries the
// firmware widgets use: /Daily/Sleep/{0..-6}/Data gives, per night, the
// sleeping altitude, minimum HR, highest SpO2, average HRV and a sleep
// quality score, and Daily/Spo2 holds the latest spot SpO2 reading. These
// are read with $.get rather than listed in the manifest: a missing manifest
// path stops the app from loading, whereas a missing $.get path just never
// calls back, so watches without them fall back to the app-observed stay
// below. The last MAX_NIGHTS nights are kept in localStorage, so trips
// longer than the watch's 7-night window still work, and nights below
// LOW_ALTITUDE build a personal sea-level baseline.
//
// 1. Exposure model (the prior). Sleeping altitude drives acclimatization.
//    Each night, A moves toward that night's altitude with first-order
//    kinetics (TAU_UP), capped at MAX_GAIN_PER_DAY to mirror the 500 m/day
//    sleeping-ascent guideline; above a lower sleeping altitude A decays
//    back (TAU_DOWN, about a one-week half-life). Time since the last night
//    is credited at the altitude the app has seen since then.
// 2. Physiology (the evidence). The latest nights at the current sleeping
//    altitude are compared with the baseline, each marker giving a 0-1
//    fraction from "first night at this altitude" to "adapted":
//    - SpO2 between the expected first-night and acclimatized values for
//      that altitude, corrected by the user's own low-altitude readings;
//    - sleeping HR rise over baseline against the rise expected there;
//    - HRV drop below baseline against the drop expected there;
//    - sleep quality drop below baseline (small weight).
//    Their weighted mean maps to an estimate of A. A fresh spot SpO2 reading
//    adds a smaller-weight estimate for the current altitude.
// 3. A is the weighted blend of both, but physiology may lift A by at most
//    MAX_PHYS_LEAD of the gap above the exposure model, so one good night
//    can't claim full adaptation on day one; it can lower A without limit.
//
// Warning signs override the status: SpO2 well below even first-night
// levels, a large sleeping HR rise, or sleeping more than 500 m higher than
// the night before above 3000 m. All constants are approximations from
// field data and guidelines, an indicator rather than a medical assessment.
//
// Fast ascent raises an alert (tone/vibration and the a.html popup): either
// that sleeping-altitude jump, or being RAPID_GAP above the acclimatized
// altitude while above CAUTION_ALTITUDE, e.g. driving or riding a lift
// straight up from low altitude. It repeats at most every ALERT_REPEAT while
// the ascent lasts and re-arms once the gap closes by SAME_ALTITUDE.
//
// The lower button switches to l.html, a live graph of altitude and score
// over the last 60 minutes. The samples are kept here, where they survive
// switching views (a template is rebuilt each time it is shown and has no
// storage), and sent to it a page at a time while it is shown: see
// sendLivePage. Pressing it again opens g.html, a graph of the last 7
// calendar nights: each night's sleeping altitude and the score the model
// gives it the morning after (night0..6, 0 = last recorded night, packed as
// altitude * 128 + score, -1 = untracked). The upper button steps back
// through the same views in reverse.

var STATE_KEY = 'altiaccli_state_v2';
var DAY = 86400;
var THRESHOLD = 1500;          // m; everyone counts as adapted up to here
var MIN_SPAN = 1000;           // m; deficit scale near THRESHOLD, so 1600 m never reads as 0%
var LOW_ALTITUDE = 1000;       // m; nights below this build the personal baseline
var CAUTION_ALTITUDE = 2500;   // m; warnings only above this
var SAME_ALTITUDE = 300;       // m; nights and readings this close count as the same altitude
var MAX_NIGHTS = 28;           // nightly records kept in localStorage
var WATCH_NIGHTS = 7;          // the watch exposes /Daily/Sleep/0/Data .. /Daily/Sleep/-6/Data
var EVIDENCE_NIGHTS = 2;       // latest nights at the current sleeping altitude used as evidence
var BASELINE_NIGHTS = 10;      // baseline is a running mean, then a ~10-night moving average
var MIN_SLEEP = 3 * 3600;      // s; shorter sleeps are naps or tracking gaps
var STALE_NIGHT = 1.5 * DAY;   // s; an older last night says nothing about today
var SPOT_MAX_AGE = 2 * 3600;   // s; older spot SpO2 readings are ignored
var REFRESH = 900;             // s; re-read the watch history this often
var GRAPH_NIGHTS = 7;          // calendar nights in the graph view (night0..6)
var LIVE_SAMPLE = 60;          // evaluate() calls (about 1 s each) between live graph samples (l.html)
var LIVE_POINTS = 60;          // samples kept: 60 minutes
var LIVE_PAGE = 7;             // samples per page (live0..live6)

var TAU_UP = 3;                // days; acclimatization time constant (~90% in a week at 3000 m)
var MAX_GAIN_PER_DAY = 500;    // m; the 500 m/day sleeping-ascent guideline above 3000 m
var RAPID_GAP = 1000;          // m above the acclimatized altitude that counts as ascending too fast
var ALERT_REPEAT = 6 * 3600;   // s; a standing fast-ascent alert repeats at most this often
var TAU_DOWN = 10;             // days; de-acclimatization time constant

var W_TIME = 1;                // blend weights: exposure model, then markers by how specific
var W_SPO2 = 0.6;              // they are to altitude (SpO2 most, sleep quality least)
var W_HR = 0.35;
var W_HRV = 0.25;
var W_SLEEP = 0.1;
var W_SPOT = 0.25;
var MAX_PHYS_LEAD = 0.5;       // share of the gap above the exposure model physiology may close

// Expected sleeping SpO2 (%) of a lowlander on the first night at an altitude
// and once acclimatized to it (approximate, compiled from field data, e.g.
// Luks & Swenson 2011, "Pulse oximetry at high altitude").
var SPO2_ALT = [0, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000, 5500, 6000];
var SPO2_ACUTE = [97.5, 97, 96, 94, 92, 90, 87.5, 85, 82.5, 80, 77, 74];
var SPO2_ADAPTED = [97.5, 97.3, 96.5, 95.5, 94, 93, 91, 89.5, 88, 86, 84, 81];
var SPO2_LOW = 4;              // %; this far below the first-night value is a warning sign
var HR_RISE_PER_KM = 0.08;     // acute sleeping HR rise, share of baseline per km above LOW_ALTITUDE
var HRV_DROP_PER_KM = 0.12;    // acute sleeping HRV drop, share of baseline per km above LOW_ALTITUDE
var RESIDUAL = 0.3;            // share of the acute HR rise / HRV drop that remains once adapted

// status: 0 = below THRESHOLD, 1 = not acclimatized, 2 = acclimatizing, 3 = acclimatized,
// 4 = caution: low SpO2, 5 = caution: high sleeping HR, 6 = caution: ascent too fast
var CAUTION_SPO2 = 4;
var CAUTION_HR = 5;
var CAUTION_ASCENT = 6;

var state;                     // persisted: nights, baseline, app-observed stay
var model;                     // derived from the nights, rebuilt when they change
var spot = null;               // latest spot SpO2 reading
var lastRequest = 0;
var nightsChanged = true;
var stateChanged = false;
var currentTemplate = 't';     // 't' = score view, 'g' = last 7 nights graph, 'l' = live graph, 'a' = fast-ascent alert
// Live graph history: ticks = evaluate() calls since the first sample, n =
// index of the newest sample (1 = first), alts/scores = the last LIVE_POINTS
// samples (null = no altitude), page = next page to send, seq = pages sent
// (tags each page).
var live = { ticks: 0, n: 0, alts: [], scores: [], page: 0, seq: 0 };

var clamp01 = function (x) {
  return x < 0 ? 0 : (x > 1 ? 1 : x);
};

var inRange = function (x, min, max) {
  return typeof x === 'number' && x >= min && x <= max ? x : null;
};

var interpolate = function (xs, ys, x) {
  if (x <= xs[0]) return ys[0];
  for (var i = 1; i < xs.length; i++) {
    if (x <= xs[i]) return ys[i - 1] + (ys[i] - ys[i - 1]) * (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
  }
  return ys[ys.length - 1];
};

var median = function (nights, key) {
  var v = [];
  for (var i = 0; i < nights.length; i++) {
    if (nights[i][key] !== null) v.push(nights[i][key]);
  }
  if (!v.length) return null;
  v.sort(function (a, b) { return a - b; });
  var m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

// Moves acclimatized altitude a toward the altitude lived at for `days`.
var expose = function (a, altitude, days) {
  var target = Math.max(altitude, THRESHOLD);
  if (target > a) {
    return a + Math.min((target - a) * (1 - Math.exp(-days / TAU_UP)), MAX_GAIN_PER_DAY * days);
  }
  return target + (a - target) * Math.exp(-days / TAU_DOWN);
};

var parseNight = function (d) {
  if (!d || !(d.duration >= MIN_SLEEP) || typeof d.altitude !== 'number') return null;
  var end = d.endTimeUTC || d.endTime;
  if (!(end > 0)) return null;
  var hr = inRange(d.minimumHr, 0.3, 4); // Hz
  return {
    start: d.startTimeUTC || d.startTime || end - d.duration,
    end: end,
    alt: d.altitude,
    hr: hr === null ? null : hr * 60,
    spo2: inRange(d.maximumSpO2, 50, 100),
    hrv: inRange(d.averageHrv, 1, 300),
    quality: inRange(d.quality, 1, 100)
  };
};

var sameNight = function (a, b) {
  for (var key in b) {
    if (a[key] !== b[key]) return false;
  }
  return true;
};

var learnBaseline = function (night) {
  var keys = ['alt', 'hr', 'spo2', 'hrv', 'quality'];
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    if (night[key] === null) continue;
    var n = Math.min((state.baseN[key] || 0) + 1, BASELINE_NIGHTS);
    state.base[key] = n > 1 ? state.base[key] + (night[key] - state.base[key]) / n : night[key];
    state.baseN[key] = n;
  }
};

var storeNight = function (data) {
  var night = parseNight(data);
  if (!night) return;
  var nights = state.nights;
  var i = nights.length;
  while (i > 0 && nights[i - 1].end > night.end) i--;
  if (i > 0 && nights[i - 1].end === night.end) {
    if (sameNight(nights[i - 1], night)) return;
    nights[i - 1] = night;
  } else {
    if (night.alt < LOW_ALTITUDE) learnBaseline(night);
    nights.splice(i, 0, night);
    if (nights.length > MAX_NIGHTS) nights.shift();
  }
  nightsChanged = true;
  stateChanged = true;
};

var storeSpot = function (d) {
  var m = d && d.data;
  if (!m || !(m.timestamp > 0) || inRange(m.absolute, 50, 100) === null) return;
  if (typeof m.confidence === 'number' && m.confidence < 50) return;
  spot = { t: m.timestamp, spo2: m.absolute };
};

// Asks the watch for its nightly sleep summaries and latest spot SpO2.
var requestHistory = function () {
  if (typeof $ === 'undefined' || !$.get) return;
  try {
    for (var i = 0; i < WATCH_NIGHTS; i++) {
      $.get('/Daily/Sleep/' + (-i) + '/Data', storeNight);
    }
    $.get('/Daily/Spo2', storeSpot);
  } catch (e) {
    // Resources not available on this watch; the stay-based fallback applies.
  }
};

// The user's low-altitude SpO2 against the expected value there; corrects
// for sensor bias and for the "highest SpO2 of the night" metric reading high.
var spo2Offset = function () {
  if (!state.baseN.spo2) return 0;
  var offset = state.base.spo2 - interpolate(SPO2_ALT, SPO2_ADAPTED, state.base.alt);
  return Math.max(-3, Math.min(3, offset));
};

// Places an SpO2 reading taken at altitude h between the expected first-night
// value (0) and the acclimatized value (1). Null where the two are too close
// to stand out from sensor noise.
var spo2Evidence = function (spo2, h, weight) {
  var acute = interpolate(SPO2_ALT, SPO2_ACUTE, h);
  var gap = interpolate(SPO2_ALT, SPO2_ADAPTED, h) - acute;
  if (spo2 === null || gap < 0.5) return null;
  var calibrated = spo2 - spo2Offset();
  return {
    f: clamp01((calibrated - acute) / gap),
    w: weight * clamp01(gap / 3) * (state.baseN.spo2 ? 1 : 0.7),
    low: h >= CAUTION_ALTITUDE && calibrated < acute - SPO2_LOW
  };
};

// Turns the latest nights at sleeping altitude h into an estimate of A.
var physiology = function (nights, h) {
  var sum = 0;
  var weight = 0;
  var caution = 0;
  var km = (h - LOW_ALTITUDE) / 1000;
  var add = function (f, w) {
    sum += w * f;
    weight += w;
  };

  var s = spo2Evidence(median(nights, 'spo2'), h, W_SPO2);
  if (s) {
    add(s.f, s.w);
    if (s.low) caution = CAUTION_SPO2;
  }

  var hr = median(nights, 'hr');
  if (hr !== null && state.baseN.hr) {
    var rise = state.base.hr * HR_RISE_PER_KM * km;
    var hrRise = hr - state.base.hr;
    add(1 - clamp01((hrRise - RESIDUAL * rise) / ((1 - RESIDUAL) * rise)), W_HR * clamp01(rise / 5));
    if (!caution && h >= CAUTION_ALTITUDE && hrRise > Math.max(10, 1.5 * rise)) caution = CAUTION_HR;
  }

  var hrv = median(nights, 'hrv');
  if (hrv !== null && state.baseN.hrv) {
    var drop = Math.min(0.6, HRV_DROP_PER_KM * km);
    var hrvDrop = 1 - hrv / state.base.hrv;
    add(1 - clamp01((hrvDrop - RESIDUAL * drop) / ((1 - RESIDUAL) * drop)), W_HRV * clamp01(drop / 0.2));
  }

  var quality = median(nights, 'quality');
  if (quality !== null && state.baseN.quality) {
    add(1 - clamp01((state.base.quality - quality) / 20), W_SLEEP);
  }

  if (!weight) return null;
  return { a: THRESHOLD + (h - THRESHOLD) * sum / weight, w: weight, alt: h, caution: caution };
};

// Physiological evidence from the nights up to nights[i] spent at its altitude.
var evidenceAt = function (nights, i) {
  var h = nights[i].alt;
  if (h <= THRESHOLD) return null;
  var recent = [];
  for (var j = i; j >= 0 && recent.length < EVIDENCE_NIGHTS; j--) {
    if (Math.abs(nights[j].alt - h) > SAME_ALTITUDE) break;
    recent.push(nights[j]);
  }
  return physiology(recent, h);
};

// Weighted blend of the exposure model with evidence estimates {a, w, alt};
// physiology may close at most MAX_PHYS_LEAD of the gap above the exposure model.
var blend = function (exposure, estimates) {
  var sum = W_TIME * exposure;
  var weight = W_TIME;
  var top = 0;
  for (var i = 0; i < estimates.length; i++) {
    sum += estimates[i].w * estimates[i].a;
    weight += estimates[i].w;
    top = Math.max(top, estimates[i].alt);
  }
  var a = Math.min(sum / weight, exposure + MAX_PHYS_LEAD * Math.max(0, top - exposure));
  return Math.max(THRESHOLD, a);
};

var scoreFor = function (altitude, a) {
  return Math.round(100 * clamp01(1 - (altitude - a) / Math.max(altitude - THRESHOLD, MIN_SPAN)));
};

// Replays the stored nights through the exposure model, scoring each night as
// the app would have the morning after, and collects the latest evidence.
var rebuildModel = function () {
  var nights = state.nights;
  var a = THRESHOLD;
  var scores = [];
  var evidence = null;
  var i;
  for (i = 0; i < nights.length; i++) {
    var days = i ? (nights[i].end - nights[i - 1].end) / DAY : 1;
    if (days > 1.5) {
      // Untracked nights: assume the lower of the neighbouring altitudes.
      a = expose(a, Math.min(nights[i - 1].alt, nights[i].alt), days - 1);
      days = 1;
    }
    a = expose(a, nights[i].alt, days);
    evidence = evidenceAt(nights, i);
    scores.push(scoreFor(nights[i].alt, blend(a, evidence ? [evidence] : [])));
  }

  var last = nights.length ? nights[nights.length - 1] : null;
  model = {
    a: a, last: last, nightsAt: 0, evidence: evidence, fastAscent: false, exposureStart: 0,
    graphAlt: [], graphScore: [], graphTop: 2500
  };
  // Graph slots are calendar nights back from the last recorded one; -1 = untracked.
  for (i = 0; i < GRAPH_NIGHTS; i++) {
    model.graphAlt.push(-1);
    model.graphScore.push(0);
  }
  if (!last) return;

  for (i = nights.length - 1; i >= 0; i--) {
    var slot = Math.round((last.end - nights[i].end) / DAY);
    if (slot >= GRAPH_NIGHTS) break;
    if (model.graphAlt[slot] !== -1) continue;
    model.graphAlt[slot] = Math.round(nights[i].alt);
    model.graphScore[slot] = scores[i];
    model.graphTop = Math.max(model.graphTop, Math.ceil(nights[i].alt / 500) * 500);
  }

  // Unbroken run of nights above THRESHOLD; exposure counts from the first one's bedtime.
  for (i = nights.length - 1; i >= 0 && nights[i].alt > THRESHOLD; i--) {
    if (i < nights.length - 1 && nights[i + 1].end - nights[i].end > STALE_NIGHT) break;
    model.nightsAt++;
    model.exposureStart = nights[i].start || nights[i].end - MIN_SLEEP;
  }

  var prev = nights.length > 1 ? nights[nights.length - 2] : null;
  model.fastAscent = !!prev && last.end - prev.end < STALE_NIGHT && last.alt > 3000 &&
    last.alt - prev.alt > MAX_GAIN_PER_DAY;
};

// The app only sees altitude while it runs: a stay starts when it first sees
// the current altitude and lasts until it sees one SAME_ALTITUDE away.
var trackStay = function (altitude, now) {
  if (state.stayStart > 0 && Math.abs(altitude - state.stayAlt) <= SAME_ALTITUDE) return;
  state.stayAlt = altitude;
  state.stayStart = now;
  stateChanged = true;
};

// Acclimatized altitude right now, plus any caution status.
var estimate = function (now, altitude) {
  var last = model.last;
  var a = model.a;
  if (last) {
    var t = last.end;
    if (state.stayStart > t) {
      a = expose(a, Math.min(last.alt, state.stayAlt), (state.stayStart - t) / DAY);
      t = state.stayStart;
    }
    if (now > t) a = expose(a, state.stayStart > 0 ? state.stayAlt : last.alt, (now - t) / DAY);
  } else if (state.stayStart > 0 && now > state.stayStart) {
    a = expose(a, state.stayAlt, (now - state.stayStart) / DAY);
  }

  var estimates = [];
  var caution = 0;
  var fresh = last && now - last.end < STALE_NIGHT;

  if (fresh && model.evidence) {
    estimates.push(model.evidence);
    caution = model.evidence.caution;
  }
  if (spot && altitude > THRESHOLD && now - spot.t < SPOT_MAX_AGE) {
    var s = spo2Evidence(spot.spo2, altitude, W_SPOT);
    if (s) {
      estimates.push({ a: THRESHOLD + s.f * (altitude - THRESHOLD), w: s.w, alt: altitude });
      if (s.low) caution = CAUTION_SPO2;
    }
  }
  a = blend(a, estimates);
  var gap = altitude >= CAUTION_ALTITUDE ? altitude - a : 0;
  var fastAscent = (fresh && model.fastAscent) || gap >= RAPID_GAP;
  if (!caution && fastAscent) caution = CAUTION_ASCENT;

  return { a: a, caution: caution, fastAscent: fastAscent, rearm: !(fresh && model.fastAscent) && gap < RAPID_GAP - SAME_ALTITUDE };
};

// Seconds spent continuously above THRESHOLD: from the first night of the current
// run of high nights if it reaches last night, else from when the app first saw
// the current (high) altitude.
var exposureSeconds = function (now, altitude) {
  if (altitude <= THRESHOLD) return 0;
  var last = model.last;
  var start = now;
  if (last && model.exposureStart > 0 && now - last.end < STALE_NIGHT) start = model.exposureStart;
  if (state.stayStart > 0 && state.stayAlt > THRESHOLD) start = Math.min(start, state.stayStart);
  return Math.max(0, now - start);
};

// Tone/vibration plus the a.html popup when a fast ascent starts, repeated at
// most every ALERT_REPEAT while it lasts.
var alertFastAscent = function (est, now) {
  if (est.rearm && state.ascentAlertAt) {
    state.ascentAlertAt = 0;
    stateChanged = true;
  }
  if (!est.fastAscent || now - (state.ascentAlertAt || 0) < ALERT_REPEAT) return;
  state.ascentAlertAt = now;
  stateChanged = true;
  playIndication('Info', false, 2);
  currentTemplate = 'a';
  unload('_cm');
};

// A graph night as one output: altitude * 128 + score, or -1 when untracked.
var graphNight = function (slot) {
  var alt = model.graphAlt[slot];
  return alt < 0 ? -1 : alt * 128 + model.graphScore[slot];
};

var addLive = function (altitude, score) {
  live.alts.push(altitude);
  live.scores.push(score);
  if (live.alts.length > LIVE_POINTS) {
    live.alts.shift();
    live.scores.shift();
  }
};

// Records a live-graph sample every LIVE_SAMPLE evaluate() calls, whichever
// view is shown, starting with the first altitude. It counts calls rather than
// reading Dev/Time: on the watch, timing the samples by Dev/Time took one every
// second with empty slots between them, so the graph ran through its 60
// minutes in seconds and drew isolated dots instead of a line.
var recordLive = function (altitude, score) {
  if (!live.n && altitude === null) return;
  if (live.ticks++ % LIVE_SAMPLE) return;
  addLive(altitude, score);
  live.n++;
};

// One sample as a single output value (float32 holds integers exactly up to
// 2^24): ((altitude + 1000) * 128 + score) * 4 + tag, with 0 in place of the
// altitude/score part when there is no sample. The tag lets l.html reject a
// page read while the next one was being written.
var livePoint = function (i, tag) {
  var alt = i >= 0 ? live.alts[i] : null;
  if (alt === null || alt === undefined) return tag;
  alt = Math.round(Math.max(-999, Math.min(9999, alt)));
  return ((alt + 1000) * 128 + live.scores[i]) * 4 + tag;
};

// Sends the next page of the live history while l.html is shown: liveHead =
// index of the page's newest sample * 4 + tag (0 = none), live0..live6 = that
// sample and the six before it. Page 0 is the newest LIVE_PAGE samples, page 1
// the ones before, and so on; one page per second covers the 60 minutes in
// about 9 seconds and then keeps it current. l.html redraws only when a page
// changes what it shows, so the repeats cost it no redraw.
var sendLivePage = function (output) {
  var p = live.page;
  live.page = (p + 1) % Math.ceil(LIVE_POINTS / LIVE_PAGE);
  var tag = live.seq % 4;
  live.seq++;
  var idx = live.n - p * LIVE_PAGE;
  var i = live.alts.length - 1 - p * LIVE_PAGE;
  output.liveHead = idx > 0 ? idx * 4 + tag : 0;
  // Literal output names only: the build maps each one to a slot.
  output.live0 = livePoint(i, tag);
  output.live1 = livePoint(i - 1, tag);
  output.live2 = livePoint(i - 2, tag);
  output.live3 = livePoint(i - 3, tag);
  output.live4 = livePoint(i - 4, tag);
  output.live5 = livePoint(i - 5, tag);
  output.live6 = livePoint(i - 6, tag);
};

function evaluate(input, output) {
  var now = Number(input.Time || 0);
  // Dev/Time is documented as seconds since 1970. A value this large can only
  // be milliseconds, which would make the history re-read every second.
  if (now > 1e11) now = Math.floor(now / 1000);
  var altitude = typeof input.Altitude === 'number' ? input.Altitude : null;

  if (now > 0 && now - lastRequest >= REFRESH) {
    lastRequest = now;
    requestHistory();
  }
  if (now > 0 && altitude !== null) trackStay(altitude, now);
  if (nightsChanged) {
    rebuildModel();
    nightsChanged = false;
    // Literal output names only: the build maps each one to a slot.
    output.night0 = graphNight(0);
    output.night1 = graphNight(1);
    output.night2 = graphNight(2);
    output.night3 = graphNight(3);
    output.night4 = graphNight(4);
    output.night5 = graphNight(5);
    output.night6 = graphNight(6);
    output.graphTop = model.graphTop;
  }

  var score = null;
  if (now > 0 && altitude !== null) {
    var est = estimate(now, altitude);
    score = scoreFor(altitude, est.a);
    var status = 0;
    if (altitude > THRESHOLD) {
      status = est.caution || (score < 40 ? 1 : (score < 75 ? 2 : 3));
    }
    output.acclimatization = score;
    output.acclimatizedAltitude = Math.round(est.a);
    output.timeAtAltitude = Math.round(exposureSeconds(now, altitude));
    output.status = status;
    alertFastAscent(est, now);
  }

  recordLive(altitude, score);
  if (currentTemplate === 'l') sendLivePage(output);

  if (stateChanged) {
    stateChanged = false;
    try {
      localStorage.setObject(STATE_KEY, state);
    } catch (e) {
      // Ignore storage boundaries if present.
    }
  }
}

// main.js loaded and system starts calling evaluate()
function onLoad(input, output) {
  var saved = null;
  try {
    saved = localStorage.getObject(STATE_KEY);
  } catch (e) {
    saved = null;
  }

  state = {
    nights: (saved && saved.nights && typeof saved.nights.length === 'number') ? saved.nights : [],
    base: (saved && saved.base) || {},
    baseN: (saved && saved.baseN) || {},
    stayAlt: (saved && typeof saved.stayAlt === 'number') ? saved.stayAlt : 0,
    stayStart: Number((saved && saved.stayStart) || 0),
    ascentAlertAt: Number((saved && saved.ascentAlertAt) || 0)
  };
  nightsChanged = true;
  currentTemplate = 't';

  output.acclimatization = 0;
  output.acclimatizedAltitude = 0;
  output.timeAtAltitude = 0;
  output.status = 0;
  output.liveHead = 0;
}

/* Other available callbacks:
function onExerciseStart() {}    // Is evaluated on exercise start
function onExercisePause() {}    // Is evaluated on exercise pause
function onExerciseContinue() {} // Is evaluated when continuing exercise after pause
function onLap() {}              // Is evaluated on every lap change
function onAutoLap() {}          // Is evaluated on every autolap change
function onInterval() {}         // Is evaluated on interval
function onPoolLength() {}       // Is evaluated after each pool length (swimming)
*/

// The lower button cycles score view -> live graph (event 3) -> nights graph
// (event 2) -> score view (event 1) and the upper button goes the other way;
// event 1 also dismisses the fast-ascent popup.
function onEvent(input, output, eventId) {
  currentTemplate = eventId === 2 ? 'g' : (eventId === 3 ? 'l' : 't');
  live.page = 0; // the live graph gets its newest samples first
  unload('_cm'); // Unload & reload the screen to rerun getUserInterface
}

// Is evaluated when a user enters the SuuntoPlus sports app screen the first
// time and when the screen is reloaded. Essentially defines what is shown on
// the screen by returning the wanted HTML template.
function getUserInterface() {
  return {
    template: currentTemplate
  };
}

// Defines the info shown at the bottom of the exercise summary info shown after the exercise.
// These values are also provided to SuuntoApp.
// This is called when exercise ends and also when user backs from exercise start panel
// without starting the exercise.
function getSummaryOutputs(input, output) {
  return [
    { id: 's', name: 'Acclimatization', format: 'Count_Fourdigits', value: output.acclimatization, postfix: '%' },
    { id: 'a', name: 'Acclimatized to', format: 'Altitude_Fourdigits', value: output.acclimatizedAltitude },
    { id: 'n', name: 'Nights at altitude', format: 'Count_Fourdigits', value: model ? model.nightsAt : 0 },
    { id: 't', name: 'Time above 1500 m', format: 'Duration_Fourdigits', value: output.timeAtAltitude }
  ];
}
