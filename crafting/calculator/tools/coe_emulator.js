// Compares nothing itself: it plays every currency on every item type in Craft of Exile's own emulator and
// writes down the exact odds. Paste into the console of https://www.craftofexile.com/?game=poe2, then
//   lines = await coeEmulator().sweep({seed: 1})     and save them, one per line, in tests/coe_sweep.txt.
// Each random number the emulator asks for is replaced by every possible choice in turn, so odds are exact.
// Reload the page when done. Nothing is sent to the site.
// Line: base | item level | rarity | mods | mode action sub omens catalyst | results | hash of the odds
window.coeEmulator = function () {
  const real = {rand: poec_rand, values: poec_simRollValues, roll: poec_simRollAffix, remove: poec_simRemoveAffix, unveil: poec_simUnveilMod, random: Math.random};
  const patched = {  // two slips in the emulator's code, corrected; used only for lines marked "fixed" (README.md)
    unveil: (0, eval)('(' + String(real.unveil).replace('varr.splice(k,1)', 'varr=varr.filter(v=>v.id!=picks[picks.length-1].id)') + ')'),
    roll: (0, eval)('(' + String(real.roll).replace('if(tmodpool[i].tags.indexOf("|"+tagid+"|"))', 'if(tmodpool[i].tags.indexOf("|"+tagid+"|")>-1&&poecd.modifiers.seq[poecd.modifiers.ind[tmodpool[i].id]].ntgb!=1)') + ')'),
  };
  // Two holes in the site's data stop it: one Dagger mod has no family, and a few wand and focus mods have no tags.
  poecd.modifiers.seq.forEach(m => { m.modgroups = m.modgroups || []; });
  const untagged = poecd.modifiers.seq.filter(m => m.mtypes == null);
  const PARTS = {even: [0, 1, 2, 3, 4, 5].map(i => [(i + 0.5) / 6, 1]), reveal: [[0.4, 16], [0.875, 3], [0.975, 1]]};
  let script, draws, parts, roll, unveil, whole;  // whole: treat all tiers of a mod as one choice, for Alchemy
  const draw = total => {
    const at = draws.length < script.length ? script[draws.length] : 0;
    draws.push({total: Math.round(total), at, width: 1});
    return at;
  };
  const widen = (from, weights) => weights.forEach((w, i) => { if (draws[from + i]) draws[from + i].width = Math.round(w); });
  function install(fixed) {
    untagged.forEach(m => { m.mtypes = fixed ? '|' : null; });
    roll = fixed ? patched.roll : real.roll; unveil = fixed ? patched.unveil : real.unveil;
    window.poec_rand = (min, max) => min + draw(max);
    window.poec_simRollValues = () => [];
    Math.random = () => {
      const total = parts.reduce((s, p) => s + p[1], 0), at = draw(total);
      let start = 0, i = 0;
      while (start + parts[i][1] <= at) start += parts[i++][1];
      draws[draws.length - 1].width = parts[i][1];
      return parts[i][0];
    };
    window.poec_simRollAffix = (...a) => { const n = draws.length, r = roll(...a); if (r) widen(n, r.map((m, i) => whole ? m.chance * draws[n + i].total : m.weight)); return r; };
    window.poec_simRemoveAffix = (...a) => { const n = draws.length, r = real.remove(...a); if (r && draws[n]) widen(n, [r.chance * draws[n].total]); return r; };
  }
  function restore() {
    window.poec_rand = real.rand; window.poec_simRollValues = real.values; window.poec_simRollAffix = real.roll;
    window.poec_simRemoveAffix = real.remove; Math.random = real.random; crsim_bypass = null; crsim_catalyst = null;
  }

  // ---- items
  const modOf = id => poecd.modifiers.seq[poecd.modifiers.ind[id]], tiersOf = (id, b) => (poecd.tiers[id] || {})[b] || [];
  const SPECIAL = {portent_amulet: [3, 2], lament_amulet: [2, 3], absent_amulet: [2, 2], penumbra_amulet: [5, 1], penumbra_ring: [5, 1], tenebrous_amulet: [1, 5],
                   tenebrous_ring: [1, 5], gloam_amulet: [2, 4], gloam_ring: [2, 4], dusk_amulet: [4, 2], dusk_ring: [4, 2]};
  const special = new Set(Object.values(specialBases).map(String)), pools = {};
  const kinds = poecd.bases.seq.filter(b => b.is_legacy != '1').map(b => {
    const g = poecd.bgroups.seq[poecd.bgroups.ind[b.id_bgroup]], half = g.max_affix / 2;
    return {name: b.name_base, base: b.id_base, group: b.id_bgroup, bitem: (poecd.bitems.seq.find(i => i.id_base == b.id_base && !special.has(i.id_bitem)) || {}).id_bitem, slots: [half, half], rare: g.is_rare == '1', jewellery: g.is_catalyst == '1'};
  });
  for (const [k, slots] of Object.entries(SPECIAL)) {
    const i = poecd.bitems.seq[poecd.bitems.ind[specialBases[k]]], parent = kinds.find(x => x.base == i.id_base);
    kinds.push({...parent, name: i.name_bitem, bitem: i.id_bitem, slots});
  }
  function pool(kind, ilvl) {
    const key = kind.base + '@' + ilvl + (roll == patched.roll);
    if (!pools[key]) {
      crsim_settings = {ilvl, exmods: '', bitem: kind.bitem, base: kind.base, influences: null, rarity: 'rare', bgroup: kind.group, quality: 0};
      crsim_data = {is_notable: false}; crsim_mgrpdata = {}; crsim_affbymgrp = {};
      poec_simBuildCatalystData(); poec_simBuildFullModpool(kind.base);
      pools[key] = {fmodpool: crsim_data.fmodpool, mtypes: crsim_data.mtypes, mgrpdata: crsim_mgrpdata};
    }
    return pools[key];
  }
  const affix = (base, text) => {
    const [, id, tier, flags] = /^(\d+):(\d+)([fd]*)$/.exec(text), mod = modOf(id), t = tiersOf(id, base)[+tier];
    return {atype: mod.affix, bench: 0, frac: flags.includes('f') ? 1 : 0, maven: 0, id, mgrp: flags.includes('d') ? 10 : mod.id_mgroup, modgroups: mod.modgroups, nvalues: t.nvalues, rolls: [], tindex: +tier, weight: t.weighting};
  };
  function setItem(kind, ilvl, rarity, item, cat) {
    const iaffixes = item.map(t => affix(kind.base, t)), iaffbt = {prefix: 0, suffix: 0}, full = {prefix: kind.slots[0], suffix: kind.slots[1]};
    iaffixes.forEach(a => iaffbt[a.atype]++);
    const catalyst = cat ? {id: poecd.catalysts.seq.find(c => c.name_catalyst == cat).id_catalyst, val: 20} : null;
    crsim_catalyst = catalyst;
    crsim_bypass = {iaffixes, iaffbt, cmaxaffgrp: rarity == 'rare' ? full : rarity == 'magic' ? {prefix: 1, suffix: 1} : {prefix: 0, suffix: 0}, maxaffgrp: full, meta_flags: {}, implicits: null, eldritch: null, imprint: null, dominance: null,
                    ...pool(kind, ilvl), base: kind.base, bitem: kind.bitem, bgroup: kind.group, rarity, is_rare: 1, is_catalyst: kind.jewellery ? 1 : 0, catalyst, influences: null, corrupted: 0, quality: 0, ilvl};
  }

  // ---- exact odds of one use
  const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
  const text = (a, item) => a.id == -1 ? '?' + a.atype : whole ? a.id : a.id + ':' + a.tindex + (a.frac ? 'f' : '') + (item.includes(a.id + ':' + a.tindex + 'd') ? 'd' : '');
  function once(kind, ilvl, rarity, item, [mode, action, sub, omens, cat, only]) {
    draws = [];
    setItem(kind, ilvl, rarity, item, cat);
    if (only) {  // the emulator ignores catalysts when an omen is on, so close the other side by hand instead
      const other = only == 'prefix' ? 'suffix' : 'prefix';
      crsim_bypass.cmaxaffgrp = {...crsim_bypass.cmaxaffgrp, [other]: crsim_bypass.iaffbt[other]};
    }
    if (mode == 'reveal') {
      parts = PARTS.reveal;
      crsim_bypass.iaffixes.push({atype: action, frac: 0, maven: 0, id: -1, mgrp: -1, modgroups: null, minimumLevel: +sub, atLeastOneOfType: omens ? +omens : null, veiledRerolls: 0});
      const picks = unveil(null, true);
      widen(1, picks.map(p => +tiersOf(p.id, kind.base)[p.tier].weighting));
      return picks.map(p => p.id + ':' + p.tier).sort().join('/');
    }
    parts = PARTS.even;
    simState = true; nsim_error = null; nsim_cstep = 0; crsimCurrentActiveOmens = omens ? omens.split('+') : [];
    poec_simApplyCraftGO(null, {mode, action, subaction: sub || null}, true);
    return simState && crsim_bypass.iaffixes ? crsim_bypass.iaffixes.map(a => text(a, item)).sort().join(',') : 'refused';
  }
  function exact(...use) {
    const out = new Map(), todo = [[]];
    while (todo.length) {
      script = todo.pop();
      const result = once(...use);
      let n = 1n, d = 1n;
      for (const x of draws) { n *= BigInt(x.width); d *= BigInt(x.total); }
      const old = out.get(result);
      if (old) [n, d] = [old[0] * d + n * old[1], old[1] * d];
      const g = gcd(n, d);
      out.set(result, [n / g, d / g]);
      for (let i = Math.max(script.length - 1, 0); i < draws.length; i++) {
        const next = draws[i].at + draws[i].width;
        if (next < draws[i].total) todo.push([...draws.slice(0, i).map(x => x.at), next]);
      }
    }
    return out;
  }

  // ---- what to try
  let s = 1;
  const rnd = () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const any = list => list[Math.floor(rnd() * list.length)];
  function randomItem(kind, ilvl, rarity, count, {fractured = false, desecrated = false, blocker = false} = {}) {
    const p = pool(kind, ilvl), item = [];
    const add = (id, tier, flag = '') => item.push(id + ':' + tier + flag);
    if (desecrated) {
      const c = ['prefix', 'suffix'].flatMap(a => p.fmodpool[a][10] || []);
      if (!c.length) return null;
      add(any(c).id_modifier, 0, 'd');
    }
    if (blocker) {
      const c = ['prefix', 'suffix'].flatMap(a => p.fmodpool[a][1] || []).filter(m => m.tgb);
      if (c.length) { const m = any(c); add(m.id_modifier, Math.floor(rnd() * m.tiers.length)); }
    }
    Math.random = rnd; window.poec_simRollValues = () => [];
    try {
      while (item.length < count) {
        setItem(kind, ilvl, rarity, item, null);
        const b = crsim_bypass;
        if (b.iaffbt.prefix >= b.cmaxaffgrp.prefix && b.iaffbt.suffix >= b.cmaxaffgrp.suffix) break;
        const got = real.roll(null, null, null, null, 1, true, true, false, false, false, false, null, false);
        if (!got || !got.length) break;
        add(got[0].id, got[0].tindex);
      }
    } finally { restore(); }
    if (fractured && item.length) { const i = Math.floor(rnd() * item.length); if (!item[i].endsWith('d')) item[i] += 'f'; }
    return item;
  }
  function* uses(kind) {
    const G = ['normal', 'greater', 'perfect'], hi = () => 82, lo = () => 1 + Math.floor(rnd() * 81), size = kind.slots[0] + kind.slots[1];
    const mk = (r, n, o) => { const i = rnd() < 0.35 ? lo() : hi(); return [i, r, randomItem(kind, i, r, n, o)]; };
    const cur = (a, g, om = '', cat = '') => ['currency', a, g, om, cat];
    for (const g of G) { yield [82, 'normal', [], cur('transmute', g)]; yield [lo(), 'normal', [], cur('transmute', g)]; }
    for (let k = 0; k < 2; k++) for (const g of G) yield [...mk('magic', 1, {blocker: k == 1}), cur('augmentation', g)];
    yield [...mk('magic', 2), cur('annul', 'normal')];
    if (kind.rare) {
      for (const g of G) { yield [...mk('magic', 2), cur('regal', g)]; yield [...mk('magic', 1), cur('regal', g)]; }
      for (const o of ['sinistral_coronation', 'dextral_coronation', 'homogenising_coronation']) yield [...mk('magic', 2), cur('regal', 'normal', o)];
      const rare = (n, o = {}) => mk('rare', n, {fractured: rnd() < 0.4, blocker: rnd() < 0.5, ...o}), some = (a, b) => Math.max(1, Math.min(size - 1, a + Math.floor(rnd() * (b - a + 1))));
      for (let k = 0; k < 2; k++) for (const g of G) {
        yield [...rare(some(1, 5), {desecrated: k == 1 && rnd() < 0.5}), cur('exalted', g)];
        yield [...rare(k ? size : some(2, 5), {desecrated: rnd() < 0.3}), cur('chaos', g)];
      }
      for (const o of ['sinistral_exaltation', 'dextral_exaltation', 'homogenising_exaltation']) yield [...rare(some(1, 4)), cur('exalted', any(G), o)];
      if (size >= 4) for (const o of ['greater_exaltation+sinistral_exaltation', 'greater_exaltation+dextral_exaltation', 'greater_exaltation']) yield [...rare(size - 2, {desecrated: o == 'greater_exaltation'}), cur('exalted', 'perfect', o)];
      for (const o of ['whittling', 'sinistral_erasure', 'dextral_erasure', 'whittling+dextral_erasure', 'whittling+sinistral_erasure']) yield [...rare(some(3, 6)), cur('chaos', any(G), o)];
      for (const o of ['', 'sinistral_annulment', 'dextral_annulment', 'greater_annulment']) yield [...rare(some(3, 6), {desecrated: rnd() < 0.3}), cur('annul', 'normal', o)];
      yield [...rare(some(2, 6), {desecrated: true}), cur('annul', 'normal', 'light')];
      if (size >= 4) { yield [...rare(4, {fractured: false}), cur('fracturing', '')]; yield [...rare(size, {fractured: false}), cur('fracturing', '')]; }
      for (const o of ['', 'sinistral_necromancy', 'dextral_necromancy']) { yield [...rare(some(1, 4)), ['poe2_desecration', 'ancient_ribs', '', o, '']]; yield [...rare(size), ['poe2_desecration', 'ancient_ribs', '', o, '']]; }
      if (kind.jewellery) for (const c of poecd.catalysts.seq) yield [...rare(some(2, 4)), cur('exalted', any(G), '', c.name_catalyst)];
      if (pool(kind, 82).fmodpool.prefix[10] || pool(kind, 82).fmodpool.suffix[10]) {
        for (const side of ['prefix', 'suffix']) for (const lord of ['', '39', '40', '41']) {
          if (lord && !(['1', '6', '7'].includes(kind.group) || kind.base == '4')) continue;
          const [i, r, item] = rare(some(3, 5), {blocker: false});
          if (item && item.filter(t => modOf(t.split(':')[0]).affix == side).length < kind.slots[side == 'prefix' ? 0 : 1]) yield [i, r, item, ['reveal', side, rnd() < 0.7 ? '40' : '0', lord, '']];
        }
      }
      for (const e of poecd.essences.seq) {
        if (!JSON.parse(e.tiers)[kind.base]) continue;
        const n = e.name_essence, m = / Alloy$/.test(n) ? 'poe2_alloy' : /^Lesser/.test(n) ? 'poe2_lesser_essence' : /^Greater/.test(n) ? 'poe2_greater_essence' : /^Perfect/.test(n) || /^Essence of (Hysteria|Horror|Delirium|Insanity|the Breach|the Abyss)$/.test(n) ? 'poe2_perfect_essence' : 'poe2_essence';
        if (m == 'poe2_perfect_essence' || m == 'poe2_alloy') {
          yield [...rare(some(2, 5)), [m, e.id_essence, '', '', '']]; yield [...rare(size), [m, e.id_essence, '', '', '']];
          if (m == 'poe2_perfect_essence') yield [...rare(some(3, 6)), [m, e.id_essence, '', any(['sinistral_crystallisation', 'dextral_crystallisation']), '']];
        } else { yield [...mk('magic', 1), [m, e.id_essence, '', '', '']]; yield [...mk('magic', 2), [m, e.id_essence, '', '', '']]; }
      }
    }
  }

  function odds(kind, ilvl, rarity, item, act, fixed = false, wholeMods = false) {
    install(fixed);
    whole = wholeMods;
    try { return exact(kind, ilvl, rarity, item, act); } finally { restore(); }
  }
  async function sweep({seed = 1, bases = null, onLine = null} = {}) {
  const lines = [], ch = new MessageChannel(), breathe = () => new Promise(r => { ch.port1.onmessage = r; ch.port2.postMessage(0); });
  let t0 = performance.now();
  for (const kind of kinds) {
    if (bases && !bases.includes(kind.name)) continue;
    s = seed;
    for (const [ilvl, rarity, item, act] of uses(kind)) {
      if (!item) continue;
      const slip = (act[0] == 'reveal' && act[3]) || (/greater_ex/.test(act[3]) && ['5155', '5156', '5157', '5195', '5234', '5296'].some(i => tiersOf(i, kind.base).length));
      for (const fixed of slip ? [false, true] : [false]) {
        let out;
        try { out = odds(kind, ilvl, rarity, item, act, fixed); } catch (e) { out = new Map([['no data', [1n, 1n]]]); }
        const list = [...out].map(([k, [n, d]]) => k + '=' + n + '/' + d).sort();
        const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(list.join('\n')));
        const line = [kind.name, ilvl, rarity, item.join(','), act.join(' ') + (fixed ? ' fixed' : ''), /^(refused|no data)=1/.test(list[0]) ? list[0].slice(0, 7) : list.length, [...new Uint8Array(hash)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('')].join('|');
        lines.push(line); if (onLine) onLine(line);
      }
      if (performance.now() - t0 > 300) { await breathe(); t0 = performance.now(); }
    }
  }
  return lines;
  }
  return {kinds, odds, sweep};
};
