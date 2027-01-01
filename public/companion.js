// Pond's companion — the icosahedron, big enough to have manners. It sits at the top of the newest reply, where the
// thinking is; the word beside it opens the thinking, and the body itself is a toy (see Hands on). It answers with gestures, a few struck notes and very few words.
// How it moves: limbs are faces pushed out as two rigid links with a joint; poses are driven at a constant speed and stop
// dead, like a machine. The corners of the body are small weights on springs that follow, so it gives a little when it
// starts, stops or lands — but edges stay straight and faces flat, and edges under strain flush. No face on purpose:
// the yellow spark that runs along its edges is where its mind is.
// Usage (app.js): PondCompanion.setMode('sound' | 'quiet' | 'off'); PondCompanion.feel('done')
(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const STILL = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  // Drawn in a 100 x 100 box around (0, 0). REST: how low the body sits when its legs are in; FLOOR: where feet stand.
  const R = 31, FLOOR = 47, REST = -18, PHI = (1 + Math.sqrt(5)) / 2, CLICK = Math.PI / 5;
  const V = [[-1, PHI, 0], [1, PHI, 0], [-1, -PHI, 0], [1, -PHI, 0], [0, -1, PHI], [0, 1, PHI], [0, -1, -PHI], [0, 1, -PHI], [PHI, 0, -1], [PHI, 0, 1], [-PHI, 0, -1], [-PHI, 0, 1]]
    .map((v) => { const l = Math.hypot(...v); return v.map((x) => x / l); });
  const E = [], F = [];
  const joined = (i, j) => Math.hypot(V[i][0] - V[j][0], V[i][1] - V[j][1], V[i][2] - V[j][2]) < 1.1;
  for (let i = 0; i < 12; i++) for (let j = i + 1; j < 12; j++) {
    if (!joined(i, j)) continue;
    E.push([i, j]);
    for (let k = j + 1; k < 12; k++) if (joined(i, k) && joined(j, k)) F.push([i, j, k]);
  }
  const NEXT = V.map((_, i) => V.map((__, j) => j).filter((j) => j !== i && joined(i, j)));
  // Limbs: three legs, then two arms. side: which way the joint bends; a, b: the lengths of the two links.
  const LIMBS = [{ side: -1, a: 17, b: 27, x: -29 }, { side: 1, a: 15, b: 25, x: 4 }, { side: 1, a: 17, b: 27, x: 29 }, { side: -1, a: 16, b: 21 }, { side: 1, a: 16, b: 21 }];

  // What it feels: a pose (see posture), how long it holds it, a phrase of notes [start s, Hz], and words (English; translated by t()).
  const FEELINGS = {
    ask: { pose: 'ask', ms: 3000, notes: [[0, 440], [0.12, 494], [0.24, 698]], say: 'This one needs your OK.' },
    go: { pose: 'nod', ms: 1000, notes: [[0, 494], [0.1, 659]], say: 'Okay. Going.' },
    wont: { pose: 'nod', ms: 1000, notes: [[0, 494], [0.12, 392]], say: 'Okay. Not doing it.' },
    done: { pose: 'found', ms: 2200, notes: [[0, 523], [0.09, 659], [0.18, 784], [0.27, 1047]], say: 'Done. Look.' },
    nod: { pose: 'nod', ms: 900 },
    found: { pose: 'found', ms: 2600, notes: [[0, 523], [0.09, 659], [0.18, 784], [0.27, 1047], [0.27, 784]], say: 'Found something. Look.' },
    news: { pose: 'nod', ms: 1300, say: 'Something came in.' }, // the notification has its own chime
    made: { pose: 'proud', ms: 4600, notes: [[0, 392], [0, 494], [0.2, 523], [0.2, 659], [0.2, 784]], say: 'Had spare time. Made you something.' },
    thanks: { pose: 'jig', ms: 2800, notes: [[0, 523], [0.12, 659], [0.24, 784]], say: 'That felt good.' },
    broke: { pose: 'broke', ms: 4200, notes: [[0, 440], [0.18, 415], [0.36, 330]], say: 'That broke. Try once more?' },
    stopped: { pose: 'nod', ms: 900, say: 'Okay. Stopped.' },
    back: { pose: 'wave', ms: 3200, notes: [[0, 392], [0.1, 523], [0.2, 659], [0.36, 523], [0.46, 659], [0.56, 784]], say: 'You’re back. You’re back!' },
    open: { pose: 'show', ms: 1500, notes: [[0, 494], [0.08, 740]] }, // the thinking opens below it
    shut: { pose: 'nod', ms: 700, notes: [[0, 740], [0.08, 494]] },
    dizzy: { pose: 'dizzy', ms: 2200, notes: [[0, 330], [0.5, 330]], say: 'Everything’s spinning…' }, // you spun it hard
    twelve: { pose: 'found', ms: 2600, notes: [[0, 523], [0.08, 659], [0.16, 784], [0.24, 1047], [0.36, 1319], [0.36, 1047]], say: 'All twelve! Again!' }, // every corner pressed
    // what it can show when the engine asks for it (the react tool, or the answer to a poke); the words come with the call
    joy: { pose: 'jig', ms: 2600, notes: [[0, 523], [0.1, 659], [0.2, 784], [0.32, 1047]] },
    laugh: { pose: 'laugh', ms: 1700, notes: [[0, 784], [0.13, 659], [0.26, 784], [0.39, 659], [0.52, 784]] },
    wow: { pose: 'found', ms: 2200, notes: [[0, 440], [0.12, 880]] },
    proud: { pose: 'proud', ms: 3000, notes: [[0, 392], [0.14, 523], [0.28, 659]] },
    shy: { pose: 'shy', ms: 2600, notes: [[0, 659], [0.16, 587]] },
    curious: { pose: 'curious', ms: 2400, notes: [[0, 494], [0.14, 698]] },
    wave: { pose: 'wave', ms: 2600, notes: [[0, 523], [0.12, 659]] },
    yes: { pose: 'nod', ms: 1000, notes: [[0, 494], [0.1, 659]] },
    no: { pose: 'no', ms: 1100, notes: [[0, 494], [0.14, 392]] },
    sad: { pose: 'sad', ms: 3600, notes: [[0, 440], [0.24, 392]] },
    // accents while it works, short and silent: they ride on top of the spinning (see accent)
    look: { pose: 'look', ms: 800 }, // a tool goes out to fetch something
    make: { pose: 'make', ms: 1000 }, // a tool builds or runs something
    recall: { pose: 'recall', ms: 800 }, // a tool looks something up at home
    got: { pose: 'got', ms: 750 }, // the data came back
    oops: { pose: 'oops', ms: 700 }, // the tool failed
    words: { pose: 'words', ms: 700 }, // the first words of the reply
    // little things it does by itself when nothing is going on (no sound)
    tilt: { pose: 'tilt', ms: 1400 },
    stand: { pose: 'stand', ms: 3600 },
    walk: { pose: 'walk', ms: 4600 },
  };
  const TOOL_WORDS = [
    [/^web_search$/, 'Looking around.'],
    [/email|ms365/, 'Reading the mail.'],
    [/browser|web_fetch|http_request/, 'Going to see.'],
    [/event|calendar|reminder/, 'Checking the days.'],
    [/memory|note/, 'Remembering.'],
    [/run_|write_file|edit_file|artifact/, 'Building it.'],
  ];
  // Your greeting grows a note as you get to know each other (counted on this device only).
  const HELLO = [659, 988, 784, 1175, 1319], HELLO_AT = [0, 0, 5, 20, 60];
  const SEEN_KEY = 'pond_companion_seen', HELLO_KEY = 'pond_companion_hellos';
  const store = {
    get(k) { try { return Number(localStorage.getItem(k)) || 0; } catch { return 0; } },
    set(k, v) { try { localStorage.setItem(k, String(v)); } catch { /* storage blocked */ } },
  };
  // Pressed again and again, it talks back: one short word a press, getting further into it. A run picks one of these.
  const BACKTALK = [
    ['Hm?', 'What?', 'Hey.', 'That tickles.', 'Okay, okay.', 'Hey!', 'You’re enjoying this.', 'Me too.'],
    ['Oh!', 'You again.', 'Yes?', 'I’m here.', 'Still here.', 'Boop.', 'Boop back.', 'One more?'],
    ['Mm?', 'Not there.', 'There.', 'Bit left.', 'Yes, that one.', 'Ahh.', 'Don’t stop.', 'Okay, stop. No, don’t.'],
  ];
  const sec = () => performance.now() / 1000;
  const tr = (s) => (window.t ? window.t(s) : s);

  let mode = 'off', root = null, btn, sayEl, thinkBtn, thinkLabel, slot, lines, dots, limbs, sparks;
  let act = null, asking = false, working = false, night = false, onScreen = true; // act = the feeling being shown now
  let ptr = null, typedAt = -1e9, touchedAt = Date.now(), helloAt = -1e9, metAt = 0, met = false, flashAt = -1e9;
  let yaw = Math.random() * 6, yawGoal = yaw, clickedAt = 0, spin = 0;
  let prev = 0, drawn = 0, raf = 0, sayTimer = 0, stillTimer = 0, saidTool = '', quirkAt = sec() + 20;
  const live = () => mode !== 'off' && root && root.isConnected;

  // ---------- Sound: struck stone and metal, short and dry ----------
  let ac = null;
  function audible() {
    if (mode !== 'sound' || document.hidden) return false;
    try {
      if (localStorage.getItem('pond_sound') === 'false' || localStorage.getItem('pond_mute') === 'true') return false;
      if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return false; // browsers block sound before the first click
      ac = ac || new (window.AudioContext || window.webkitAudioContext)();
      ac.resume();
      return true;
    } catch { return false; }
  }
  function strike(notes, loud = 1) {
    if (!notes || !audible()) return;
    try {
      for (const [at, f] of notes) for (const [mul, vol, len] of [[1, 0.07, 0.26], [2.76, 0.022, 0.11], [5.4, 0.012, 0.04]]) { // a struck bar's overtones
        const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime + 0.01 + at;
        o.frequency.value = Math.min(12000, f * mul);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(vol * loud, t + 0.002);
        g.gain.exponentialRampToValueAtTime(0.0001, t + len);
        o.connect(g).connect(ac.destination);
        o.start(t); o.stop(t + len + 0.02);
      }
    } catch { /* no audio here */ }
  }
  // A ratchet tooth: a dry tick without a pitch, so a spin that slows down gets sparser and quieter but never slides down.
  let tickBuf = null;
  function tick(loud) {
    if (!audible()) return;
    try {
      if (!tickBuf) {
        const n = Math.round(ac.sampleRate * 0.012), d = (tickBuf = ac.createBuffer(1, n, ac.sampleRate)).getChannelData(0);
        for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (n * 0.14));
      }
      const b = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
      b.buffer = tickBuf; f.type = 'bandpass'; f.frequency.value = 2900; f.Q.value = 0.9; g.gain.value = loud;
      b.connect(f).connect(g).connect(ac.destination); b.start();
    } catch { /* no audio here */ }
  }
  const clack = () => { if (act && act.loud) strike([[0, 1650 + Math.random() * 250]], 0.16); }; // a joint locking

  function say(text, ms = 3600, asIs = false) { // asIs: the engine's own words, already in your language
    clearTimeout(sayTimer);
    sayEl.textContent = asIs ? String(text) : tr(text);
    sayEl.classList.toggle('long', asIs);
    sayEl.classList.add('on');
    sayTimer = setTimeout(() => sayEl.classList.remove('on'), ms);
  }

  // ---------- Feelings ----------
  function feel(name) {
    const f = FEELINGS[name];
    if (!f || !live()) return;
    const now = sec();
    if (act && act.name === name && now - act.at < 1) return;
    if (act?.kept && now < act.until && (name === 'nod' || name === 'done')) return;
    act = { name, pose: f.pose, at: now, until: now + f.ms / 1000, loud: Boolean(f.notes) };
    strike(f.notes);
    if (f.say) say(f.say);
    wake();
  }
  // The engine shows a feeling. It holds until it has played out, even if the reply ends meanwhile.
  function react(name, text) {
    const key = name === 'nod' ? 'yes' : name;
    if (!Object.hasOwn(FEELINGS, key) || !live()) return;
    feel(key);
    if (act) act.kept = true;
    if (text) say(text, Math.max(3200, 1800 + String(text).length * 120), true);
  }
  // You stopped after a few pokes: the engine gets to answer, and if it has nothing, a line of its own.
  let asked = 0;
  async function poked(count) {
    const mine = ++asked, own = () => { say('Done already?', 2200); feel('tilt'); };
    if (typeof api.onPoke !== 'function') { own(); return; }
    say('Hmm…', 45_000); feel('tilt');
    let a = null;
    try { a = await api.onPoke(count); } catch { /* offline */ }
    if (mine !== asked || toy.grab || working || sec() - toy.at < 1) { if (sayEl.textContent === tr('Hmm…')) sayEl.classList.remove('on'); return; } // you moved on
    if (a?.say) react(a.feeling, a.say); else own();
  }
  function setAsking(on) {
    if (asking === Boolean(on)) return;
    asking = Boolean(on);
    if (asking) feel('ask');
    wake();
  }
  function toolStarted(name) {
    const n = String(name || ''), hit = TOOL_WORDS.find(([re]) => re.test(n));
    accent(/run_|write_|edit_|save_|create_|add_|set_|artifact|send_|draft_|blender/.test(n) ? 'make' : /memory|note|event|calendar|reminder|list_|skill|settings|task/.test(n) ? 'recall' : 'look');
    if (!hit || hit[1] === saidTool || !live()) return; // each kind of work is said once per reply
    saidTool = hit[1];
    say(hit[1], 2400);
  }
  const toolDone = (ok) => accent(ok ? 'got' : 'oops');
  const speaking = () => accent('words');
  // A small move on top of the thinking. It never covers a real feeling, and a burst of calls doesn't become a twitch.
  const ACCENTS = new Set(['look', 'make', 'recall', 'got', 'oops', 'words']), accentAt = {};
  function accent(name) {
    const now = sec();
    if (STILL || asking || (act && now < act.until && !ACCENTS.has(act.name)) || !toy.over || now - (accentAt[name] ?? -9) < (name === 'oops' ? 1 : 2.5)) return;
    accentAt[name] = now;
    feel(name);
  }
  // Its hand has met your pointer.
  function greet() {
    const now = sec();
    flashAt = now;
    if (now - helloAt < 4) return;
    helloAt = now;
    const n = store.get(HELLO_KEY) + 1;
    store.set(HELLO_KEY, n);
    strike(HELLO.slice(0, HELLO_AT.filter((x) => n >= x).length).map((f, k) => [k * 0.085, f]));
    say(night ? '…mm.' : n > 1 && HELLO_AT.includes(n) ? 'Our hello got longer.' : 'Tap.', 1600);
  }

  // ---------- Hands on ----------
  // Press a corner and it dents and pops back with its own note; flick it and it spins, clicking over its notches until
  // one catches; hold it and it squashes, let go and it jumps. Pressed corners stay lit until you have found all twelve.
  const NOTES = [262, 294, 330, 392, 440, 523, 587, 659, 784, 880, 1047, 1175], LIT_FOR = 25;
  const toy = { grab: null, corner: -1, dentTill: 0, at: -1e9, run: 0, talk: 0, twirl: 0, peak: 0, tip: 0, tipV: 0, air: 0, airV: 0, squash: 0, notch: 0, tickAt: 0, lit: new Set(), touch: false, over: true };
  const tumbling = () => Boolean(toy.grab?.drag || toy.twirl || toy.tip || toy.tipV);
  const handled = (now) => Boolean(toy.grab || toy.air > 0 || toy.airV || toy.squash > 0 || now - toy.at < 1.3);
  const buzz = (ms) => { if (toy.touch) try { navigator.vibrate?.(ms); } catch { /* not on this device */ } };
  function press(corner) {
    const now = sec();
    if (now - toy.at > 2.2) { toy.run = 0; toy.talk = Math.floor(Math.random() * BACKTALK.length); }
    if (now - toy.at > LIT_FOR) toy.lit.clear();
    asked += 1; // an answer still on its way is stale now
    toy.corner = corner; toy.at = now; toy.dentTill = now + 0.09; toy.over = false; toy.run += 1;
    if (act && !asking) act = null; // whatever it was doing, you have its attention
    strike([[0, NOTES[corner]]], 0.9);
    buzz(12);
    toy.lit.add(corner);
    if (toy.lit.size === V.length) { toy.lit.clear(); toy.over = true; setTimeout(() => feel('twelve'), 160); } else {
      const lines = BACKTALK[toy.talk], n = toy.run - 1;
      if (night) say('…five more minutes.', 2200);
      else if (n < lines.length) say(lines[n], 1500);
      else if (n % 6 === 0) say(lines[lines.length - 1], 1500);
    }
    if (STILL) feel('nod');
    wake();
  }
  // The corner under the finger: the nearest one on the side that faces you.
  function cornerAt(x, y) {
    let best = 0, near = 1e9;
    Q.forEach((q, i) => { const d = q ? Math.hypot(q[0] - x, q[1] - y) + (depth[i] < -0.15 ? 60 : 0) : 1e9; if (d < near) { near = d; best = i; } });
    return best;
  }
  const inBox = (e) => { const b = btn.getBoundingClientRect(), u = b.width / 100 || 1; return [(e.clientX - b.left - b.width / 2) / u, (e.clientY - b.top - b.height / 2) / u]; };
  function grabbed(e) {
    if (e.button || toy.grab) return;
    const [x, y] = inBox(e), now = sec();
    toy.touch = e.pointerType === 'touch';
    try { btn.setPointerCapture(e.pointerId); } catch { /* already gone */ }
    toy.caught = Math.abs(toy.twirl) > 2; toy.twirl = 0; toy.tipV = 0; // a finger on a spinning toy stops it
    toy.grab = { id: e.pointerId, x, y, x0: x, y0: y, at: now, moved: now, vx: 0, vy: 0, drag: false };
    if (toy.caught) { toy.at = now; clack(); buzz(8); wake(); } else press(cornerAt(x, y));
  }
  function dragged(e) {
    const g = toy.grab;
    if (!g || e.pointerId !== g.id || STILL) return;
    const [x, y] = inBox(e), now = sec();
    if (!g.drag) {
      if (Math.hypot(x - g.x0, y - g.y0) < 9) return;
      g.drag = true; toy.squash = 0; toy.dentTill = 0; toy.peak = 0; g.x = x; g.y = y; g.moved = now;
      if (act && !asking) act = null;
      return;
    }
    const dx = (x - g.x) / R, dy = (y - g.y) / R, dt = Math.max(0.004, now - g.moved);
    yaw += dx; yawGoal = yaw; toy.tip += dy; // it rolls under the finger
    g.vx += (dx / dt - g.vx) * 0.5; g.vy += (dy / dt - g.vy) * 0.5;
    g.x = x; g.y = y; g.moved = now; toy.at = now;
    wake();
  }
  function released(e, dropped) {
    const g = toy.grab, now = sec();
    if (!g || e.pointerId !== g.id) return;
    toy.grab = null; toy.at = now;
    const cap = (v) => Math.max(-30, Math.min(30, v));
    if (g.drag) {
      const thrown = !dropped && now - g.moved < 0.09;
      toy.twirl = thrown ? cap(g.vx * 1.25) : 0.01; toy.tipV = thrown ? cap(g.vy) : 0; toy.peak = Math.abs(toy.twirl);
      if (toy.peak > 14) say('Wheee.', 1400);
    } else if (toy.squash > 0.15 && !dropped) {
      toy.airV = 130 + 210 * toy.squash; boing(toy.squash); buzz(18);
      if (toy.squash > 0.5) say('Boing.', 1300);
      toy.squash = 0;
    } else { toy.squash = 0; if (!toy.caught && !dropped && !STILL) toy.airV = 75; }
    wake();
  }
  // A spring let go: one low knock with its octave. No slide, no wobble.
  const boing = (k) => strike([[0, 196], [0.012, 392]], 0.7 + 0.5 * k);
  // One small step of its physics.
  function play(now, dt, thinking) {
    const g = toy.grab;
    if (g && !g.drag && now - g.at > 0.22) { // held: it gives, then trembles at the bottom
      if (!toy.squash && !toy.caught) say('Mmmph.', 1600);
      toy.squash = Math.min(1, toy.squash + dt / 0.75); toy.at = now;
    }
    if (toy.air > 0 || toy.airV) {
      toy.air += toy.airV * dt; toy.airV -= 950 * dt;
      if (toy.air <= 0) {
        const hit = -toy.airV;
        toy.air = 0; toy.airV = hit > 130 ? hit * 0.36 : 0;
        for (const w of Q) if (w) { w[2] += (w[0] - x_()) * hit * 0.012; w[3] += (w[1] < FLOOR - 24 ? 0.9 : 0.1) * hit; } // the top comes down on the bottom
        if (hit > 90) { strike([[0, 262]], Math.min(0.5, hit / 700)); buzz(6); }
      }
    }
    if (!(g && g.drag)) {
      if (toy.twirl) {
        yaw += toy.twirl * dt; yawGoal = yaw;
        toy.twirl *= Math.exp(-dt * 0.95);
        if (Math.abs(toy.twirl) < 1.6) { // too slow to get over the next notch: it catches
          if (!thinking) yawGoal = Math[toy.peak < 1.6 ? 'round' : toy.twirl > 0 ? 'ceil' : 'floor'](yaw / CLICK) * CLICK;
          toy.twirl = 0;
          if (toy.peak > 14 && !working && !asking) { toy.over = true; feel('dizzy'); }
        }
      }
      if (toy.tip || toy.tipV) { // tipped over, it rights itself — the long way round if you threw it hard
        const home = Math.round(toy.tip / (2 * Math.PI)) * 2 * Math.PI;
        if (Math.abs(toy.tipV) > 7) toy.tipV *= Math.exp(-dt * 0.95); else toy.tipV += ((home - toy.tip) * 70 - toy.tipV * 7) * dt;
        toy.tip += toy.tipV * dt;
        if (Math.abs(toy.tipV) < 0.15 && Math.abs(toy.tip - home) < 0.01) toy.tip = toy.tipV = 0;
      }
    }
    const notch = Math.floor(yaw / CLICK) + Math.floor(toy.tip / CLICK);
    if (notch !== toy.notch) {
      toy.notch = notch;
      if (tumbling() && now - toy.tickAt > 0.032) { // a ratchet: louder the faster it goes
        toy.tickAt = now;
        const v = Math.min(30, Math.max(Math.abs(toy.twirl), Math.abs(toy.tipV)));
        tick(0.1 + v * 0.006);
        if (v < 12) buzz(4);
      }
    }
    if (!toy.over && !g && now - toy.at > 1.4 && !tumbling()) { // you stopped
      toy.over = true;
      if (toy.run >= 3 && !working && !asking) poked(toy.run);
    }
  }
  const x_ = () => S.x || 0;

  // ---------- Motion ----------
  const S = {};
  const Q = V.map(() => null); // the corners as weights: [x, y, vx, vy]
  const depth = V.map(() => 0); // how far each faces you, -1 to 1
  // A servo: goes to its target at a constant speed, then stops dead.
  function servo(k, target, dt, rate) {
    const v = k in S ? S[k] : target, d = target - v;
    return (S[k] = Math.abs(d) <= rate * dt ? target : v + Math.sign(d) * rate * dt);
  }
  const currentPose = (now) => (act && now < act.until ? act.pose : asking ? 'ask' : working ? 'think' : night ? 'night' : 'calm');
  const step = (t, perSec, n = 2) => Math.floor(t * perSec) % n; // time in beats: everything changes on a beat, nothing drifts

  // Where everything should be. legs: [x, y] for each foot (null = tucked in); arms likewise; up: how high the body stands.
  function posture(pose, t, now) {
    const p = { roll: 0, tilt: 0.42, up: 5, x: 0, dim: 1, legs: null, arms: [null, null], turn: 4.5, hop: 0 };
    const feet = () => LIMBS.slice(0, 3).map((l) => [l.x, FLOOR]);
    if (pose === 'think') { p.turn = 1e9; p.tilt = 0.48 + Math.sin(now * 3.2) * 0.06; } // spins and bounces like the small one in mascot.js (the bounce is CSS)
    if (pose === 'look') { p.roll = 0.2; if (t < 0.55) p.arms[1] = [47, -20]; } // an arm shoots out
    if (pose === 'make') { p.tilt = 0.6; if (t < 0.8) p.arms = step(t, 7) ? [[-41, 20], [41, 38]] : [[-41, 38], [41, 20]]; } // hammers away
    if (pose === 'recall') { p.roll = -0.3; p.tilt = 0.2; } // looks up, thinking back
    if (pose === 'got') { p.hop = t < 0.45 ? 20 * Math.sin((Math.PI * t) / 0.45) : 0; if (t < 0.4) p.arms = [[-37, -30], [37, -30]]; } // jumps and catches it
    if (pose === 'oops') { p.roll = t < 0.45 ? (step(t, 13) ? 0.2 : -0.2) : 0; p.dim = 0.6; } // a quick shake
    if (pose === 'words') p.roll = 0.24; // leans toward the text
    if (pose === 'nod') p.tilt = t < 0.6 && !step(t, 6.5) ? 0.86 : 0.42;
    if (pose === 'tilt') p.roll = 0.36;
    if (pose === 'night') p.dim = 0.45;
    if (pose === 'ask') { p.legs = feet(); p.roll = -0.2; p.arms[1] = [27, -46]; } // hand up: a question
    if (pose === 'show') { p.legs = feet(); p.roll = 0.2; p.arms[1] = [48, 20 + step(t, 5) * 5]; } // points down at the thinking
    if (pose === 'found') { p.legs = feet(); p.up = step(t, 5) ? 12 : 4; p.arms = [[-34, -44], [34, -44]]; }
    if (pose === 'wave') { p.legs = feet(); p.up = 8; p.arms[1] = [step(t, 6) ? 46 : 30, -40]; }
    if (pose === 'proud') { p.legs = feet(); p.up = 13; p.arms = [[-23, 9], [23, 9]]; } // stands tall, hands on hips
    if (pose === 'jig') {
      p.legs = feet(); p.up = 7;
      if (t > 0.6) { p.legs[step(t, 8, 3)][1] -= 10; p.arms = step(t, 4) ? [[-46, -22], [44, 14]] : [[-44, 14], [46, -22]]; }
      else p.arms = [[-46, -4], [46, -4]];
    }
    if (pose === 'stand') { p.legs = feet(); p.up = 11; p.roll = t < 1.1 || t > 3 ? 0 : t < 2 ? -0.24 : 0.24; } // stands up and looks both ways
    if (pose === 'walk') { // a few quick steps out, a pause, and back
      p.legs = feet();
      p.x = 16 * (t < 0.7 ? 0 : t < 1.9 ? (t - 0.7) / 1.2 : t < 2.7 ? 1 : t < 3.9 ? 1 - (t - 2.7) / 1.2 : 0);
      p.gait = (t > 0.7 && t < 2) || (t > 2.7 && t < 4);
    }
    if (pose === 'laugh') { p.hop = t < 1.2 ? 7 * Math.abs(Math.sin(t * 13)) : 0; p.roll = t < 1.2 ? (step(t, 8) ? 0.12 : -0.12) : 0; }
    if (pose === 'shy') { p.roll = -0.3; p.tilt = 0.95; p.up = REST; p.arms = [[-20, -2], [20, -2]]; } // hides behind its hands
    if (pose === 'curious') { p.legs = feet(); p.up = 9; p.roll = t < 1.2 ? 0.34 : -0.3; }
    if (pose === 'no') p.roll = t < 0.8 ? (step(t, 7) ? 0.3 : -0.3) : 0;
    if (pose === 'sad') { p.tilt = 0.95; p.roll = 0.16; p.dim = 0.55; }
    if (pose === 'dizzy') { // staggers on wide legs
      p.legs = [[-36, FLOOR], [2, FLOOR], [36, FLOOR]]; p.up = 3; p.x = 7 * Math.sin(t * 7) * Math.max(0, 1 - t / 2); p.roll = 0.34 * Math.sin(t * 7 + 0.8) * Math.max(0, 1 - t / 2);
    }
    if (pose === 'broke') { // legs give way
      p.legs = [[-45, FLOOR], [10, FLOOR + 1], [45, FLOOR]];
      p.up = t < 0.5 ? 5 : REST; p.roll = t < 0.5 ? 0 : -0.24; p.dim = 0.6;
      if (t > 1.2 && t < 1.5) p.legs[2][1] -= 6; // one last twitch
    }
    // At rest it turns toward your pointer, or down toward your words as you type — a notch at a time.
    if (!p.legs && pose !== 'think' && pose !== 'nod' && !ACCENTS.has(pose)) {
      if (ptr && Math.hypot(ptr[0], ptr[1]) < 240) { p.roll += Math.round(ptr[0] / 60) * 0.07; p.tilt += Math.round(ptr[1] / 60) * 0.07; p.turn = 1e9; }
      else if (now - typedAt < 1.6) { p.tilt += 0.24; p.turn = 1e9; }
    }
    return p;
  }

  // Tint an edge by how hard it is working (in quarters, so a resting edge is never touched).
  function flush(ln, k) {
    const q = Math.min(4, Math.round(k * 4));
    if (ln._flush === q) return;
    ln._flush = q;
    ln.style.stroke = q ? `color-mix(in srgb, var(--pm-stain, #e8749f) ${q * 25}%, currentColor)` : '';
  }

  // One limb: a face of the body, inset and pushed out as a first link, a joint, and a second link ending in a point.
  function drawLimb(l, n, goal, P, cx, cy, dm, dt) {
    const spec = LIMBS[n];
    if (goal) {
      if (l.face < 0) { // take the free face that points that way
        const d = Math.hypot(goal[0] - cx, goal[1] - cy) || 1, used = limbs.map((o) => o.face);
        const score = (f) => f.reduce((sum, i) => sum + ((P[i][0] - cx) * (goal[0] - cx) + (P[i][1] - cy) * (goal[1] - cy)) / d + P[i][2] * 9, 0);
        l.face = F.map((f, i) => [used.includes(i) ? -1e9 : score(f), i]).sort((a, b) => b[0] - a[0])[0][1];
        l.at = [...goal];
      }
      const dx = goal[0] - l.at[0], dy = goal[1] - l.at[1], d = Math.hypot(dx, dy), far = 230 * dt; // the tip travels in straight lines
      l.at = d <= far ? [...goal] : [l.at[0] + (dx / d) * far, l.at[1] + (dy / d) * far];
    }
    const was = l.out;
    l.out = Math.max(0, Math.min(1, l.out + (goal ? dt : -dt) / 0.24));
    if (goal && was < 1 && l.out === 1) clack();
    const shown = l.face >= 0 && l.out > 0;
    if (l.shown !== shown) { l.shown = shown; l.g.setAttribute('visibility', shown ? 'visible' : 'hidden'); }
    if (!shown) { l.face = -1; return null; }
    const base = F[l.face].map((i) => P[i]), hx = (base[0][0] + base[1][0] + base[2][0]) / 3, hy = (base[0][1] + base[1][1] + base[2][1]) / 3;
    // Two links of fixed length: where the joint has to be for the tip to land on its spot.
    const vx = l.at[0] - hx, vy = l.at[1] - hy, raw = Math.hypot(vx, vy) || 1, d = Math.max(spec.b - spec.a + 0.5, Math.min(spec.a + spec.b - 0.5, raw));
    const dir = Math.atan2(vy, vx), bend = Math.acos(Math.max(-1, Math.min(1, (spec.a ** 2 + d ** 2 - spec.b ** 2) / (2 * spec.a * d))));
    const joint = [dir + bend, dir - bend].map((g) => [hx + Math.cos(g) * spec.a, hy + Math.sin(g) * spec.a])
      .sort((p, q) => (q[0] * spec.side - q[1] * 0.4) - (p[0] * spec.side - p[1] * 0.4))[0];
    const tip = [hx + Math.cos(dir) * d, hy + Math.sin(dir) * d];
    const first = Math.min(1, l.out * 2), second = Math.max(0, l.out * 2 - 1); // one link slides out, locks, then the other
    const jx = hx + (joint[0] - hx) * first, jy = hy + (joint[1] - hy) * first, ex = jx + (tip[0] - joint[0]) * second, ey = jy + (tip[1] - joint[1]) * second;
    const ring = (x, y, k) => base.map((b) => [x + (b[0] - hx) * k, y + (b[1] - hy) * k]);
    const inset = ring(hx, hy, 0.36), knee = ring(jx, jy, 0.24);
    const set = (ln, a, b) => { ln.setAttribute('x1', a[0].toFixed(2)); ln.setAttribute('y1', a[1].toFixed(2)); ln.setAttribute('x2', b[0].toFixed(2)); ln.setAttribute('y2', b[1].toFixed(2)); };
    for (let i = 0; i < 3; i++) { set(l.lines[i], inset[i], inset[(i + 1) % 3]); set(l.lines[3 + i], inset[i], knee[i]); set(l.lines[6 + i], knee[i], knee[(i + 1) % 3]); set(l.lines[9 + i], knee[i], [ex, ey]); }
    const work = goal && (l.out < 1 || Math.hypot(goal[0] - l.at[0], goal[1] - l.at[1]) > 0.5) ? 0.75 : 0;
    for (let i = 0; i < 3; i++) { flush(l.lines[3 + i], work); flush(l.lines[9 + i], work); }
    l.g.setAttribute('opacity', (0.9 * dm).toFixed(2));
    l.dot.setAttribute('cx', ex.toFixed(2)); l.dot.setAttribute('cy', ey.toFixed(2)); l.dot.setAttribute('r', 1.8);
    l.path = [[hx, hy], [jx, jy], [ex, ey]];
    return l.out === 1 ? [ex, ey] : null;
  }

  function frame(now, dt) {
    const pose = currentPose(now), t = act && now < act.until ? now - act.at : 0, p = posture(pose, t, now);
    play(now, dt, working && !asking);
    const held = handled(now), loose = tumbling();
    if (loose || toy.squash > 0 || toy.air > 6) { p.legs = null; p.arms = [null, null]; p.gait = false; p.turn = 1e9; } // limbs in while it is being thrown about
    p.hop += toy.air;
    // Legs first, then the body rises; on the way back the body sits down before the legs fold in.
    const legs = limbs.slice(0, 3), planted = legs.every((l) => l.out === 1), up = 'up' in S ? S.up : REST;
    const y0 = servo('up', p.legs && planted ? p.up : REST, dt, 95), x0 = servo('x', p.x, dt, 60);
    const sat = up <= REST + 0.5, turning = !p.legs && sat && legs.every((l) => l.out === 0);
    if (turning && now - clickedAt > p.turn) { clickedAt = now; yawGoal += CLICK; }
    const thinking = pose === 'think' || (working && ACCENTS.has(pose)), fast = pose === 'think' || pose === 'got' || pose === 'words'; // an arm needs it to slow down
    if (thinking !== root.classList.contains('thinking')) root.classList.toggle('thinking', thinking);
    spin += ((thinking && !STILL && !toy.grab ? (fast ? 2.9 : 0.5) : 0) - spin) * Math.min(1, dt * (p.legs || (thinking && !fast) ? 14 : 4.5)); // eases in and out of the spin
    if (spin > 0.05) { yaw += spin * dt; yawGoal = yaw; } else yaw += Math.max(-7 * dt, Math.min(7 * dt, yawGoal - yaw));
    const ro = servo('roll', p.roll, dt, 3.4), ti = servo('tilt', p.tilt, dt, 4.5) + toy.tip, dm = servo('dim', p.dim, dt, 2);

    // Where the corners belong: turn, tip and roll.
    const T = V.map(([x, y, z]) => {
      const x1 = x * Math.cos(yaw) + z * Math.sin(yaw), z1 = -x * Math.sin(yaw) + z * Math.cos(yaw);
      const y2 = y * Math.cos(ti) - z1 * Math.sin(ti), z2 = y * Math.sin(ti) + z1 * Math.cos(ti);
      return [x0 + (x1 * Math.cos(ro) + y2 * Math.sin(ro)) * R, -y0 - p.hop + (x1 * Math.sin(ro) - y2 * Math.cos(ro)) * R, z2];
    });
    const dent = servo('dent', now < toy.dentTill || (toy.grab && !toy.grab.drag && !toy.caught) ? 1 : 0, dt, 22);
    if (dent > 0 && toy.corner >= 0) T.forEach((q, i) => { // the pressed corner goes in, the ones around it give a little, the rest bulge
      const k = 1 - dent * (i === toy.corner ? 0.62 : NEXT[toy.corner].includes(i) ? 0.12 : -0.07);
      q[0] = x0 + (q[0] - x0) * k; q[1] = -y0 - p.hop + (q[1] + y0 + p.hop) * k;
    });
    if (toy.squash > 0) { // pressed flat against the floor
      const k = toy.squash * (2 - toy.squash), shake = toy.squash === 1 ? (step(now, 30) ? 0.7 : -0.7) : 0;
      T.forEach((q) => { q[0] = x0 + (q[0] - x0) * (1 + 0.24 * k) + shake; q[1] = FLOOR - (FLOOR - q[1]) * (1 - 0.46 * k); });
    }

    // Where they are: each is pulled to its place by a spring, never far enough to lose the shape, and stops at the floor.
    const P = T.map((q, i) => {
      const w = Q[i] || (Q[i] = [q[0], q[1], 0, 0]);
      for (const a of [0, 1]) {
        if (pose === 'think' && !held) { w[a] += (q[a] - w[a]) * Math.min(1, dt * 90); w[2 + a] = 0; continue; } // a steady spin, without the springs trailing behind
        w[2 + a] += ((q[a] - w[a]) * (held ? 1000 : 520) - w[2 + a] * (held ? 9 : 17)) * dt; // in your hands it is springier
        w[a] += w[2 + a] * dt;
      }
      const ox = w[0] - q[0], oy = w[1] - q[1], o = Math.hypot(ox, oy);
      const give = held ? 15 : 8;
      if (o > give) { w[0] = q[0] + (ox / o) * give; w[1] = q[1] + (oy / o) * give; }
      if (w[1] > FLOOR) { w[1] = FLOOR; w[3] = Math.min(0, w[3]); }
      depth[i] = q[2];
      return [w[0], w[1], q[2]];
    });

    // Reaching out: an arm unfolds toward your pointer when it comes close.
    const cy = -y0 - p.hop, near = ptr && !p.legs && !held && !loose ? Math.hypot(ptr[0] - x0, ptr[1] - cy) : 1e9, hand = near > 34 && near < 66 ? (ptr[0] < x0 ? 0 : 1) : -1;
    if (hand >= 0) p.arms[hand] = ptr;

    const front = (z) => Math.max(0, Math.min(1, (z + 1) / 2));
    E.forEach(([i, j], k) => {
      const l = lines[k], z = front((P[i][2] + P[j][2]) / 2);
      l.setAttribute('x1', P[i][0].toFixed(2)); l.setAttribute('y1', P[i][1].toFixed(2));
      l.setAttribute('x2', P[j][0].toFixed(2)); l.setAttribute('y2', P[j][1].toFixed(2));
      l.setAttribute('stroke-opacity', ((0.24 + 0.76 * z) * dm).toFixed(2));
      l.setAttribute('stroke-width', (0.7 + 1 * z).toFixed(2));
      const strain = Math.abs(Math.hypot(P[i][0] - P[j][0], P[i][1] - P[j][1]) - Math.hypot(T[i][0] - T[j][0], T[i][1] - T[j][1]));
      flush(l, strain < 0.8 || (pose === 'think' && !held) ? 0 : strain / 4);
    });
    if (toy.lit.size && now - toy.at > LIT_FOR) toy.lit.clear();
    P.forEach((q, i) => {
      const z = front(q[2]), c = dots[i], lit = toy.lit.has(i);
      if (c._lit !== lit) { c._lit = lit; c.classList.toggle('lit', lit); }
      c.setAttribute('cx', q[0].toFixed(2)); c.setAttribute('cy', q[1].toFixed(2)); c.setAttribute('r', (1.3 + 1.6 * z + (lit ? 0.9 : 0)).toFixed(2));
      c.setAttribute('fill-opacity', ((0.3 + 0.7 * z) * dm).toFixed(2));
    });
    limbs.forEach((l, n) => {
      let goal = n < 3 ? (p.legs ? p.legs[n] : sat ? null : l.at) : p.arms[n - 3];
      if (n < 3 && p.gait) goal = step(now, 9, 3) === n ? [x0 + LIMBS[n].x + (p.x > x0 ? 5 : 0), FLOOR - 8] : [l.at[0], FLOOR]; // one foot in the air at a time
      else if (n < 3 && pose === 'walk' && goal) goal = [goal[0] + p.x, goal[1]];
      const tip = drawLimb(l, n, goal, P, x0, cy, dm, dt);
      if (n - 3 === hand && hand >= 0) {
        const touch = tip && Math.hypot(tip[0] - ptr[0], tip[1] - ptr[1]) < 9;
        if (!touch) { met = false; metAt = now; }
        else if (!met && now - metAt > 0.25) { met = true; greet(); } // only if you stay a moment, not for passing by
      }
    });
    if (hand < 0) { met = false; metAt = now; }
    moveSpark(mind(pose, t, now, hand, P, x0, cy), P, now, dt);
  }

  // Where its mind is. want: the corner it is drawn to (none = it wanders); limb: it runs out to that hand;
  // speed: edges a second; rest: how long it stays on a corner before moving on.
  function mind(pose, t, now, hand, P, cx, cy) {
    const toward = (x, y) => P.map((q, i) => [(q[0] - cx) * x + (q[1] - cy) * y + q[2] * 5, i]).sort((a, b) => b[0] - a[0])[0][1];
    const m = { want: -1, limb: -1, speed: 3, rest: 2, size: 3.4 };
    if (toy.squash > 0) return { ...m, want: toward(0, -1), speed: 16, size: 3.4 + 3.2 * toy.squash }; // squeezed to the top
    if (tumbling()) return { ...m, speed: 15, rest: 0, size: 4.2 };
    if (now - toy.at < 0.8 && toy.corner >= 0) return { ...m, want: toy.corner, speed: 24, size: 5 }; // rushes to where you touched
    if (hand >= 0) return { ...m, limb: 3 + hand, speed: 12, size: now - flashAt < 0.35 ? 6.5 : 3.8 }; // out to the fingertip, to meet you
    switch (pose) {
      case 'think': return { ...m, rest: 1e9 }; // stays on its corner and is carried around
      case 'look': return { ...m, limb: 4, speed: 14, size: 4 }; // out to the fingertip
      case 'make': return { ...m, want: toward(0, 1), speed: 9 };
      case 'recall': return { ...m, speed: 11, rest: 0 }; // runs around inside, searching
      case 'got': return { ...m, want: toward(0, -1), speed: 14, size: 4.8 };
      case 'oops': return { ...m, want: toward(0, 1), speed: 8, size: 1.6 };
      case 'words': return { ...m, want: toward(1, 0), speed: 9, size: 4 };
      case 'found': return { ...m, speed: 15, rest: 0, size: 4.6 };
      case 'laugh': return { ...m, speed: 13, rest: 0, size: 4.4 };
      case 'shy': return { ...m, want: toward(-1, 0.6), speed: 5, size: 2.4 };
      case 'curious': return { ...m, want: toward(t < 1.2 ? 1 : -1, 0), speed: 9, size: 4.4 };
      case 'sad': return { ...m, want: toward(0, 1), speed: 1.6, size: 2 };
      case 'dizzy': return { ...m, speed: 7, rest: 0, size: 3 };
      case 'jig': return { ...m, speed: 12, rest: 0, size: 4 };
      case 'ask': return { ...m, limb: 4, speed: 10, size: step(now, 2.5) ? 3 : 5 }; // waits in the raised hand, blinking
      case 'wave': case 'show': return { ...m, limb: 4, speed: 12, size: 4.2 };
      case 'proud': return { ...m, want: toward(0, -1), speed: 6, size: 5.2 }; // right to the top
      case 'broke': return { ...m, want: toward(0, 1), speed: 2.5, size: step(now, 7, 3) ? 2.2 : 1.2 }; // sinks to the bottom, flickering
      case 'night': return { ...m, speed: 0.7, rest: 2.5, size: 2.4 }; // on its slow rounds while you sleep
      case 'nod': return { ...m, rest: 9 };
      case 'tilt': return { ...m, want: toward(1, 0), speed: 6 };
      case 'stand': return t > 1.1 && t < 3 ? { ...m, want: toward(t < 2 ? -1 : 1, 0), speed: 9 } : m;
      case 'walk': return { ...m, want: toward(t < 2.4 ? 1 : -1, 0), speed: 6 };
      default:
        if (ptr && Math.hypot(ptr[0], ptr[1]) < 240) return { ...m, want: toward(ptr[0], ptr[1]), speed: 7 }; // follows your pointer
        if (now - typedAt < 1.6) return { ...m, want: toward(0, 1), speed: 7 }; // and your words
        return m;
    }
  }
  const spark = { a: 0, b: 0, k: 1, since: 0, limb: -1, out: 0, trail: [] };
  function moveSpark(m, P, now, dt) {
    const s = spark, limb = m.limb >= 0 && limbs[m.limb].out === 1 ? m.limb : -1;
    if (s.limb >= 0) { // on an arm: out to the hand, or home again
      const l = limbs[s.limb];
      s.out = Math.min(l.out * 2, s.out + (s.limb === limb ? 1 : -1) * m.speed * 0.6 * dt);
      if (s.out <= 0 || l.face < 0) { s.limb = -1; s.out = 0; }
    } else if (s.k < 1) {
      s.k = Math.min(1, s.k + m.speed * dt);
      if (s.k === 1) { s.last = s.a; s.a = s.b; s.since = now; }
    } else {
      const face = limb >= 0 ? F[limbs[limb].face] : null, want = face ? (face.includes(s.a) ? s.a : face[0]) : m.want;
      if (face && want === s.a) { s.limb = limb; s.out = 0; }
      else if (want >= 0 && want !== s.a) { // along the edges, whichever leads closer
        const far = (i) => Math.hypot(V[i][0] - V[want][0], V[i][1] - V[want][1], V[i][2] - V[want][2]);
        s.b = [...NEXT[s.a]].sort((x, y) => far(x) - far(y))[0]; s.k = 0;
      } else if (want < 0 && now - s.since >= m.rest) {
        const ways = NEXT[s.a].filter((i) => i !== s.last);
        s.b = ways[Math.floor(Math.random() * ways.length)]; s.k = 0;
      }
    }
    const mix = (p, q, k) => [p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k];
    let at, z = 1;
    if (s.limb >= 0) {
      const [hub, joint, tip] = limbs[s.limb].path, from = P[s.a];
      at = s.out < 0.4 ? mix(from, hub, s.out / 0.4) : s.out < 1 ? mix(hub, joint, (s.out - 0.4) / 0.6) : mix(joint, tip, s.out - 1);
    } else {
      at = s.k < 1 ? mix(P[s.a], P[s.b], s.k) : P[s.a];
      z = (P[s.a][2] + 1) / 2;
    }
    const size = servo('spark', m.size, dt, 30) * (0.72 + 0.28 * z);
    sparks.forEach((c, i) => { // the spark, and two smaller ones chasing it
      const q = s.trail[i] || (s.trail[i] = [...at]), lead = i ? s.trail[i - 1] : at, k = i ? Math.min(1, dt * 26) : 1;
      q[0] += (lead[0] - q[0]) * k; q[1] += (lead[1] - q[1]) * k;
      c.setAttribute('cx', q[0].toFixed(2)); c.setAttribute('cy', q[1].toFixed(2));
      c.setAttribute('r', (size * [1, 0.62, 0.36][i]).toFixed(2));
    });
  }

  function loop(ms) {
    raf = 0;
    if (!live() || !onScreen || document.hidden) { prev = 0; return; }
    const now = ms / 1000;
    if (act && now > act.until) act = null;
    const pose = currentPose(now), busy = act || ptr || handled(now) || tumbling() || !toy.over || pose !== 'calm' || spin > 0.05 || now - typedAt < 2 || limbs.some((l) => l.out > 0) || yaw !== yawGoal || spark.k < 1 || now - spark.since < 0.4;
    if (busy || now - drawn > 0.12) { // sitting still: a look a few times a second is plenty
      const dt = Math.min(0.06, prev ? now - prev : 0.016), n = Math.max(1, Math.ceil(dt / 0.009)); // small steps keep the springs steady
      for (let i = 1; i <= n; i++) frame(now - dt + (dt * i) / n, dt / n);
      drawn = now;
    }
    prev = now;
    raf = requestAnimationFrame(loop);
  }
  function wake() {
    if (!live()) return;
    if (!STILL) { if (!raf) raf = requestAnimationFrame(loop); return; }
    const now = act ? act.at + 0.7 : sec(); // less motion asked for: go straight to the pose
    for (let i = 0; i < 120; i++) frame(now, 1 / 60);
    clearTimeout(stillTimer);
    if (act) stillTimer = setTimeout(() => { act = null; wake(); }, Math.max(100, (act.until - sec()) * 1000));
  }

  // ---------- Where it sits: the top of the reply being written, else the newest one ----------
  const bubble = () => root?.closest('.bubble');
  const thought = () => [...(bubble()?.children || [])].filter((e) => e.classList.contains('thought-trace')).pop() || null;
  function seat() {
    if (mode === 'off' || !root) return;
    const rows = document.querySelectorAll('#messages .msg-row.assistant'), busy = document.querySelectorAll('#messages .msg-row.is-working');
    const to = (busy[busy.length - 1] || rows[rows.length - 1])?.querySelector('.bubble');
    if (!to) return;
    if (root.parentElement !== to) {
      unload();
      const tag = [...to.children].find((e) => e.classList.contains('proactive-tag'));
      if (tag) tag.after(root); else to.prepend(root);
    }
    const stones = [...to.children].find((e) => e.classList.contains('working-indicator'));
    if (stones) slot.replaceChildren(stones); // the pile of seconds goes next to it
    check();
    wake();
  }
  // Give the working indicator back to the bubble it came from.
  function unload() {
    const body = bubble()?.querySelector('.msg-body');
    for (const el of [...slot.children]) { if (body) body.before(el); else el.remove(); }
  }
  // Slow state is read off the page a few times a second, so it can't get stuck when a chat is switched mid-reply.
  function check() {
    if (!live()) return;
    const now = sec(), before = `${working}${night}`, th = thought();
    const was = working, wasNight = night, h = new Date().getHours();
    working = Boolean(document.querySelector('#messages .msg-row.is-working'));
    if (working && !was) saidTool = '';
    night = (h >= 23 || h < 6) && Date.now() - touchedAt > 3 * 60_000;
    if (night && !wasNight && !working && !asking) say('Sleep. One corner stays awake.', 6000);
    thinkBtn.hidden = !th;
    if (th) {
      const label = tr(th.classList.contains('live') ? 'Thinking…' : 'Thought');
      if (thinkLabel.textContent !== label) thinkLabel.textContent = label;
      thinkBtn.classList.toggle('live', th.classList.contains('live'));
      thinkBtn.setAttribute('aria-expanded', String(th.open));
    }
    if (th) { const name = tr(th.open ? 'Hide thinking' : 'Show thinking'); if (thinkBtn.title !== name) thinkBtn.title = name; }
    const hello = tr('Say hello to Pond');
    if (btn.getAttribute('aria-label') !== hello) btn.setAttribute('aria-label', hello);
    if (now > quirkAt) { // every half minute or so it does something small of its own accord
      quirkAt = now + 25 + Math.random() * 30;
      if (!STILL && !act && !working && !asking && !night && !ptr && now - typedAt > 5) feel(['tilt', 'stand', 'walk'][Math.floor(Math.random() * 3)]);
    }
    if (STILL && before !== `${working}${night}`) wake();
  }
  // The word beside it opens and closes the thinking.
  function toggleThinking() {
    const th = thought();
    if (!th) return;
    th.open = !th.open;
    feel(th.open ? 'open' : 'shut');
    check();
  }

  // ---------- Set-up ----------
  function build() {
    const make = (tag, cls, parent) => { const e = document.createElement(tag); e.className = cls; parent?.appendChild(e); return e; };
    root = make('div', 'companion');
    btn = make('button', 'companion-body', root);
    btn.type = 'button';
    const side = make('div', 'companion-side', root);
    sayEl = make('span', 'companion-say', side);
    sayEl.setAttribute('aria-hidden', 'true'); // the app already says all of this in words elsewhere
    const row = make('div', 'companion-row', side);
    thinkBtn = make('button', 'companion-think', row);
    thinkBtn.type = 'button';
    thinkBtn.hidden = true;
    thinkLabel = make('span', '', thinkBtn);
    if (window.flatIcon) thinkBtn.insertAdjacentHTML('beforeend', window.flatIcon('chevron-right', 11, 'companion-chev'));
    slot = make('span', 'companion-slot', row);

    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '-50 -50 100 100');
    svg.setAttribute('aria-hidden', 'true');
    const add = (n, to = svg) => to.appendChild(document.createElementNS(NS, n));
    lines = E.map(() => add('line'));
    dots = V.map(() => add('circle'));
    limbs = LIMBS.map(() => { const g = add('g'); g.setAttribute('visibility', 'hidden'); return { g, face: -1, out: 0, at: [0, 0], shown: false, lines: Array.from({ length: 12 }, () => add('line', g)), dot: add('circle', g) }; });
    sparks = [0, 1, 2].map(() => { const c = add('circle'); c.setAttribute('class', 'spark'); return c; });
    btn.appendChild(svg);
    btn.addEventListener('pointerdown', grabbed);
    btn.addEventListener('pointermove', dragged);
    btn.addEventListener('pointerup', (e) => released(e));
    btn.addEventListener('pointercancel', (e) => released(e, true)); // the finger went on to scroll the page
    btn.addEventListener('contextmenu', (e) => { if (toy.touch) e.preventDefault(); }); // a long press is a squeeze
    btn.addEventListener('click', (e) => { if (!e.detail) press(Math.floor(Math.random() * V.length)); }); // from the keyboard
    thinkBtn.addEventListener('click', toggleThinking);

    const messages = document.getElementById('messages');
    new MutationObserver(seat).observe(messages, { childList: true });
    new IntersectionObserver((es) => { onScreen = es[es.length - 1].isIntersecting; if (onScreen) wake(); }).observe(root);
    setInterval(() => { if (!document.hidden) check(); }, 300);

    const seen = () => { touchedAt = Date.now(); };
    const track = (e) => {
      seen();
      if (!live() || !onScreen || e.pointerType === 'touch') return;
      const b = btn.getBoundingClientRect(), u = b.width / 100 || 1;
      const x = (e.clientX - b.left - b.width / 2) / u, y = (e.clientY - b.top - b.height / 2) / u;
      ptr = Math.hypot(x, y) < 260 ? [x, y] : null;
    };
    document.addEventListener('pointermove', track, { passive: true });
    document.addEventListener('pointerdown', track, { passive: true });
    document.documentElement.addEventListener('pointerleave', () => { ptr = null; });
    document.addEventListener('keydown', seen, { passive: true });
    document.getElementById('input')?.addEventListener('input', () => { typedAt = sec(); });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) store.set(SEEN_KEY, Date.now());
      else { wake(); welcome(); }
    });
    window.addEventListener('pagehide', () => store.set(SEEN_KEY, Date.now()));
  }
  function welcome() {
    if (mode === 'off') return;
    const last = store.get(SEEN_KEY);
    store.set(SEEN_KEY, Date.now());
    if (last && Date.now() - last > 2 * 3_600_000) setTimeout(() => feel('back'), 600);
  }

  function setMode(m) {
    const next = ['sound', 'quiet', 'off'].includes(m) ? m : 'off';
    if (next === mode) return;
    const first = mode === 'off';
    mode = next;
    if (mode === 'off') { if (root) { unload(); root.remove(); } return; }
    if (!root) build();
    seat();
    if (first) welcome();
  }
  // "Thanks" is worth a reaction of its own.
  const THANKS = /(^|\W)(?<!\bno )(thanks|thank you|thx|good job|well done|nice work)(\W|$)|ありがと|助かった|さすが/i;
  function heard(text) { if (String(text || '').length < 80 && THANKS.test(text)) setTimeout(() => feel('thanks'), 50); } // once it has moved to the new reply

  const api = { setMode, feel, react, setAsking, toolStarted, toolDone, speaking, heard, onPoke: null }; // onPoke(count) -> { feeling, say }, set by app.js
  window.PondCompanion = api;
})();
