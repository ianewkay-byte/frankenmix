/* DJ 串烧核心算法 (浏览器 / Node 通用 UMD)
 * - detectBpm: 低频能量 -> 起音强度 -> 梳状(comb)网格打分 -> BPM + 拍点相位
 * - buildPlan: 拍点对齐 + 分频(低频交换)交叉过渡，排出时间线
 * - renderPcm16Chunks: 按块渲染 16bit 立体声 PCM（省内存，可直接拼 WAV）
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DJCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  /* ---------------- sin 查找表 ---------------- */

  const SIN_LUT_N = 1024;
  const SIN_LUT = new Float32Array(SIN_LUT_N + 1);
  for (let i = 0; i <= SIN_LUT_N; i++) SIN_LUT[i] = Math.sin((i / SIN_LUT_N) * (Math.PI / 2));

  // 带底电电平的斜坡：起点 floor，终点 1（半叠用 floor=0.5）
  function rampFloorAt(num, dur, floor) {
    if (dur <= 0) return 1;
    const x = num / dur;
    if (x <= 0) return floor;
    if (x >= 1) return 1;
    return floor + (1 - floor) * SIN_LUT[(x * SIN_LUT_N) | 0];
  }

  // 等功率斜坡：x<=0 -> 0, x>=1 -> 1, dur<=0 -> 恒为 1（无淡变）
  function rampAt(num, dur) {
    if (dur <= 0) return 1;
    const x = num / dur;
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    return SIN_LUT[(x * SIN_LUT_N) | 0];
  }

  /* ---------------- 预处理 ---------------- */

  function toMono(channels, n) {
    const out = new Float32Array(n);
    if (channels.length === 1) {
      out.set(channels[0]);
      return out;
    }
    const a = channels[0], b = channels[1];
    for (let i = 0; i < n; i++) out[i] = (a[i] + b[i]) * 0.5;
    return out;
  }

  /* ---------------- 分频：4 阶低通（两级双二次） ---------------- */

  function biquadLowpass(x, sr, fc, y) {
    const w0 = (2 * Math.PI * fc) / sr;
    const cw = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;
    const b0 = (1 - cw) / 2 / a0;
    const b1 = (1 - cw) / a0;
    const b2 = b0;
    const a1 = (-2 * cw) / a0;
    const a2 = (1 - alpha) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const n = x.length;
    for (let i = 0; i < n; i++) {
      const xi = x[i];
      const yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = yi;
      y[i] = yi;
    }
  }

  // 返回 { low:[L,R] }；high = 原信号 - low（互补，重建无失真）
  function splitBands(chL, chR, sr, cutoff) {
    const n = chL.length;
    const lowL = new Float32Array(n), lowR = new Float32Array(n);
    biquadLowpass(chL, sr, cutoff, lowL);
    biquadLowpass(lowL, sr, cutoff, lowL);
    if (chR && chR !== chL) {
      biquadLowpass(chR, sr, cutoff, lowR);
      biquadLowpass(lowR, sr, cutoff, lowR);
    } else {
      lowR.set(lowL);
    }
    return { low: [lowL, lowR] };
  }

  /* ---------------- BPM 检测 ---------------- */

  function detectBpm(mono, sr, opts) {
    opts = opts || {};
    const hop = opts.hop || Math.max(64, Math.round(sr * 0.0116)); // ~512 @44.1k
    const lpHz = opts.lpHz || 160;
    const n = mono.length;
    const nFrames = Math.floor(n / hop);

    const a = 1 - Math.exp((-2 * Math.PI * lpHz) / sr);
    const energy = new Float32Array(nFrames);
    let y = 0;
    for (let f = 0; f < nFrames; f++) {
      const end = (f + 1) * hop;
      let e = 0;
      for (let i = f * hop; i < end; i++) {
        y += a * (mono[i] - y);
        e += y * y;
      }
      energy[f] = Math.sqrt(e / hop);
    }

    // 起音强度包络（低音带 + 高音带），并各自归一化到总和 1，便于加权比较
    function makeOnset(energyArr) {
      const onset = new Float32Array(nFrames);
      let prev = energyArr[0] || 0;
      for (let f = 0; f < nFrames; f++) {
        const cur = energyArr[f];
        const d = Math.log(cur + 1e-4) - Math.log(prev + 1e-4);
        onset[f] = d > 0 ? d : 0;
        prev = cur;
      }
      const win = Math.max(4, Math.round((1.2 * sr) / hop));
      const pre = new Float64Array(nFrames + 1);
      for (let i = 0; i < nFrames; i++) pre[i + 1] = pre[i] + onset[i];
      const half = win >> 1;
      const det = new Float32Array(nFrames);
      for (let i = 0; i < nFrames; i++) {
        const L = Math.max(0, i - half), R = Math.min(nFrames, i + half + 1);
        const v = onset[i] - (pre[R] - pre[L]) / (R - L);
        det[i] = v > 0 ? v : 0;
      }
      const out = new Float32Array(nFrames);
      for (let i = 1; i < nFrames - 1; i++) {
        out[i] = det[i - 1] * 0.25 + det[i] * 0.5 + det[i + 1] * 0.25;
      }
      let tot = 0;
      for (let i = 0; i < nFrames; i++) tot += out[i];
      if (tot > 0) { const k = 1 / tot; for (let i = 0; i < nFrames; i++) out[i] *= k; }
      return out;
    }
    const o = makeOnset(energy);

    // 高音带（原信号 - 低通）的 onset：军鼓/踩镲/拍手都在这里，
    // 用来区分“一拍一个鼓”与“两拍一个鼓”的层级（避免 150 被判成 75）
    const energyHi = new Float32Array(nFrames);
    {
      let yh = 0, prev = 0;
      for (let f = 0; f < nFrames; f++) {
        const end = (f + 1) * hop;
        let e = 0;
        for (let i = f * hop; i < end; i++) {
          yh += a * (mono[i] - yh);
          const h = mono[i] - yh;
          e += h * h;
        }
        energyHi[f] = Math.sqrt(e / hop);
      }
    }
    const oHi = makeOnset(energyHi);
    const hiWeight = 0.45;

    // 梳状打分：低频带 + 0.45×高频带，同一相位下合并
    function comb(p) {
      const P = Math.floor(p);
      if (P < 2) return { score: 0, phase: 0 };
      let best = 0, bestPhase = 0;
      for (let s = 0; s < P; s++) {
        let sumL = 0, sumH = 0;
        for (let x = s; x < nFrames - 1; x += p) {
          const i = x | 0;
          const fr = x - i;
          sumL += o[i] * (1 - fr) + o[i + 1] * fr;
          sumH += oHi[i] * (1 - fr) + oHi[i + 1] * fr;
        }
        const sum = sumL + hiWeight * sumH;
        if (sum > best) { best = sum; bestPhase = s; }
      }
      return { score: best, phase: bestPhase };
    }

    const MIN_BPM = 70, MAX_BPM = 180;
    const cands = [];
    for (let bpm = MIN_BPM; bpm <= MAX_BPM + 1e-9; bpm += 0.25) {
      const p = ((60 / bpm) * sr) / hop;
      const r = comb(p);
      cands.push({ bpm, score: r.score, phase: r.phase });
    }
    let maxScore = 0;
    for (const c of cands) if (c.score > maxScore) maxScore = c.score;

    // 选 BPM：优先在 DJ 常用范围 90~175 内取得分达峰值 93% 的最小 BPM；
    // 范围内没有（如 180+ 或 <90 的极端曲子）再从全部候选里按同样规则挑。
    let pick = null;
    // 优先：范围 90~175 内得分最高者（只要得分不低于全局峰值的 78%）
    let bestIn = null;
    for (const c of cands) {
      if (c.bpm >= 90 && c.bpm <= 175 && (!bestIn || c.score > bestIn.score)) bestIn = c;
    }
    if (bestIn && bestIn.score >= maxScore * 0.78) pick = bestIn;
    if (!pick) {
      pick = cands[cands.length - 1];
      for (const c of cands) { if (c.score >= maxScore * 0.93) { pick = c; break; } }
    }

    // 局部细化（±0.6 BPM，步长 0.01）
    let bestBpm = pick.bpm, bestScore = -1, bestPhase = pick.phase, bestP = pick.p;
    for (let bpm = Math.max(MIN_BPM, pick.bpm - 0.6); bpm <= Math.min(MAX_BPM, pick.bpm + 0.6); bpm += 0.01) {
      const p = ((60 / bpm) * sr) / hop;
      const r = comb(p);
      if (r.score > bestScore) { bestScore = r.score; bestBpm = bpm; bestPhase = r.phase; bestP = p; }
    }

    // 相位亚帧细化：在最佳相位附近 ±1.5 帧内、0.05 帧步长找最优点（≈±0.6ms 精度）
    let finePhase = bestPhase, fineScore = -1;
    for (let s = bestPhase - 1.5; s <= bestPhase + 1.5; s += 0.05) {
      let sum = 0;
      for (let x = s; x < nFrames - 1; x += bestP) {
        const i = x | 0;
        const fr = x - i;
        sum += o[i] * (1 - fr) + o[i + 1] * fr;
      }
      if (sum > fineScore) { fineScore = sum; finePhase = s; }
    }
    finePhase = ((finePhase % bestP) + bestP) % bestP;

    const period = 60 / bestBpm;

    // 小节相位（downbeat）估计：常见 4/4 律动是「底鼓在 1、3 拍，军鼓/拍手在 2、4 拍」。
    // 逐个相位打分，选出让第 1 拍更像“强拍”的相位；这样 beat 0 = 小节第 1 拍。
    const perFrames = (period * sr) / hop;
    const sampleAt = (arr, x) => {
      if (x < 0 || x >= nFrames - 1) return 0;
      const i = x | 0, fr = x - i;
      return arr[i] * (1 - fr) + arr[i + 1] * fr;
    };
    let dbPhase = 0, dbBest = -1;
    for (let ph = 0; ph < 4; ph++) {
      let sc = 0;
      for (let b = ph; b * perFrames + finePhase < nFrames - 1; b += 4) {
        const f = finePhase + b * perFrames;
        sc += sampleAt(o, f);                                  // 第 1 拍底鼓
        sc += 0.8 * sampleAt(o, f + 2 * perFrames);            // 第 3 拍底鼓
        sc += 0.55 * (sampleAt(oHi, f + perFrames) + sampleAt(oHi, f + 3 * perFrames)); // 2、4 拍军鼓
      }
      if (sc > dbBest) { dbBest = sc; dbPhase = ph; }
    }

    let beatOffset = ((finePhase + dbPhase * perFrames) * hop) / sr;

    let sum = 0;
    for (const c of cands) sum += c.score;
    const confidence = maxScore > 0 ? maxScore / (sum / cands.length) : 0;

    // 逐拍时间表（gridfit）：在每拍预测位置附近找 onset 峰做亚帧吸附，允许微小速度漂移
    const beatTimes = [];
    {
      const hopSec = hop / sr;
      const nBeats = Math.max(0, Math.floor((n / sr - beatOffset) / period));
      const win = Math.max(1, Math.round((period * 0.10) / hopSec));
      const fAt = (sec) => sec / hopSec;
      for (let k = 0; k <= nBeats; k++) {
        const pred = beatOffset + k * period;
        const c = fAt(pred), ci = Math.round(c);
        let bi = ci, best = -1;
        for (let i = ci - win; i <= ci + win; i++) {
          if (i < 0 || i >= nFrames) continue;
          if (o[i] > best) { best = o[i]; bi = i; }
        }
        let off = 0;
        if (bi > 0 && bi < nFrames - 1) {
          const y0 = o[bi - 1], y1 = o[bi], y2 = o[bi + 1];
          const den = y0 - 2 * y1 + y2;
          if (Math.abs(den) > 1e-9) off = 0.5 * (y0 - y2) / den;
          off = Math.max(-0.5, Math.min(0.5, off));
        }
        beatTimes.push(pred + (bi + off - c) * hopSec);
      }
      // 单调 + 不做离谱挪动（最多 ±12% 拍长）
      for (let k = 1; k < beatTimes.length; k++) {
        const tmax = beatTimes[k - 1] + period * 1.12;
        const tmin = beatTimes[k - 1] + period * 0.88;
        if (beatTimes[k] > tmax) beatTimes[k] = tmax;
        if (beatTimes[k] < tmin) beatTimes[k] = tmin;
      }
    }

    return { bpm: bestBpm, beatOffset, confidence, frames: nFrames, hop, beatTimes };
  }

  /* ---------------- 拍点工具 ---------------- */

  function beatPeriod(bpm) { return 60 / bpm; }

  function snapToBeat(t, beatOffset, bpm) {
    const p = beatPeriod(bpm);
    return beatOffset + Math.round((t - beatOffset) / p) * p;
  }

  function beatIndexAt(t, beatOffset, bpm) {
    const p = beatPeriod(bpm);
    return Math.round((t - beatOffset) / p);
  }

  /* ---------------- 混音计划 ---------------- */

  /**
   * tracks: [{
   *   name, channels:[L,R], sampleRate, bpm, beatOffset, inSec, outSec
   * }]
   * opts: {
   *   targetBpm, transitionBeats (默认 8), tempoMatch (默认 true), normalize (默认 true),
   *   transitionStyle: 'bassswap' | 'crossfade' | 'cut'   (默认 bassswap)
   * }
   */
  // 过渡时各频段的时间窗（都相对过渡段 [0,T]）：[起点, 时长]
  //  bassswap: 高频全程等功率交叉；低频先退出歌(15%~55%)、后走进歌(55%~95%)
  //  filter  : 出歌先被低通（高频 0~45% 消失、只剩低频再 45%~90% 退），进歌先出高频(5%~55%)、低频最后进(55%~100%)
  function bandWindows(type, T) {
    if (type === 'bassswap') return {
      outHi: [0, T], outLo: [0.15 * T, 0.40 * T],
      inHi: [0, T], inLo: [0.55 * T, 0.40 * T],
    };
    if (type === 'filter') return {
      outHi: [0, 0.45 * T], outLo: [0.45 * T, 0.45 * T],
      inHi: [0.05 * T, 0.50 * T], inLo: [0.55 * T, 0.45 * T],
    };
    return { outHi: [0, T], outLo: [0, T], inHi: [0, T], inLo: [0, T] };
  }

  function buildPlan(tracks, opts) {
    opts = opts || {};
    if (!tracks.length) throw new Error('没有歌曲');
    const sr = tracks[0].sampleRate;
    const targetBpm = opts.targetBpm || tracks[0].bpm;
    const transBeats = opts.transitionBeats || 8;
    const style = opts.transitionStyle || 'bassswap';
    const doTempo = opts.tempoMatch !== false;
    const doNorm = opts.normalize !== false;
    const LOW_CUT = opts.lowCutoff || 150;
    const fadeFloor = clamp(opts.fadeFloor != null ? opts.fadeFloor : 0, 0, 0.9);
    const bus = opts.bus || 'off';

    const segs = tracks.map((t) => {
      const inSec = Math.max(0, t.inSec);
      const outSec = Math.min(t.channels[0].length / t.sampleRate, t.outSec);
      const i0 = Math.round(inSec * t.sampleRate);
      const i1 = Math.max(i0 + 1024, Math.round(outSec * t.sampleRate));
      const ch0 = t.channels[0].subarray(i0, i1);
      const ch1 = (t.channels[1] || t.channels[0]).subarray(i0, i1);
      const len = ch0.length;
      let rate = 1;
      let tempoOk = true;
      if (doTempo && t.tempoMatch !== false) {
        const want = targetBpm / t.bpm;
        rate = clamp(want, 0.90, 1.10);
        tempoOk = Math.abs(want - rate) < 1e-6;
      }
      // 分段音量：RMS 均衡 + 峰值记录（源数据可能是 Int16，需要用 scale 换算）
      const sc = t.scale || 1;
      let gain = 1, peak = 1;
      {
        let sum = 0;
        peak = 0;
        const step = Math.max(1, Math.floor(len / 200000));
        for (let i = 0; i < len; i += step) {
          const v = (ch0[i] + ch1[i]) * 0.5 * sc;
          sum += v * v;
          const a = Math.abs(ch0[i] * sc), b = Math.abs(ch1[i] * sc);
          const av = a > b ? a : b;
          if (av > peak) peak = av;
        }
        const rms = Math.sqrt(sum / Math.ceil(len / step)) || 1e-3;
        gain = clamp(0.15 / rms, 0.3, 2.5);
      }
      return {
        rate, gain, peak, ch: [ch0, ch1], scale: sc, len,
        effBpm: t.bpm * rate,
        segDur: len / t.sampleRate / rate,
        tempoOk,
        tb: (t.transitionBeats != null && t.transitionBeats > 0) ? t.transitionBeats : transBeats,
        st: (t.transitionStyle || style),
      };
    });

    const NT = segs.length;

    // 1) 每段与下一段之间的过渡时长 / 风格
    const tDur = new Array(NT).fill(0);
    const tType = new Array(NT).fill('crossfade');
    const tMismatch = new Array(NT).fill(false);
    for (let i = 0; i < NT - 1; i++) {
      const a = segs[i], b = segs[i + 1];
      const aligned = Math.abs(a.effBpm - b.effBpm) / Math.max(a.effBpm, b.effBpm) < 0.02;
      const st = a.st, tb = a.tb;
      if (st === 'cut' || st === 'echo') {
        tType[i] = st;
        tDur[i] = 0.02;
      } else if (!aligned) {
        // 速度对不上：干脆踩拍直切（不重叠，避免两套不同速度的鼓点打架）
        tType[i] = 'cut';
        tMismatch[i] = true;
        tDur[i] = 0.02;
      } else {
        const want = tb * (60 / a.effBpm);
        tDur[i] = Math.min(want, a.segDur * 0.8, b.segDur * 0.8);
        tType[i] = (st === 'crossfade' || st === 'filter') ? st : 'bassswap';
      }
    }

    // 2) 排版，并把每首的分频包络算出来
    const out = [];
    let t = 0;
    for (let i = 0; i < NT; i++) {
      const s = segs[i];
      const isFirst = i === 0;
      const isLast = i === NT - 1;
      const start = t;
      const end = start + s.segDur;
      const transIn = isFirst ? 0 : tDur[i - 1];
      const transOut = isLast ? 0 : tDur[i];
      const inType = isFirst ? null : tType[i - 1];
      const outType = isLast ? null : tType[i];

      let hiOutStart, hiOutDur, lowOutStart, lowOutDur;
      let hiInStart, hiInDur, lowInStart, lowInDur;

      if (isLast) {
        hiOutStart = end - 0.35; hiOutDur = 0.35; lowOutStart = end - 0.35; lowOutDur = 0.35;
      } else {
        const wo = bandWindows(outType, transOut);
        hiOutStart = end - transOut + wo.outHi[0]; hiOutDur = wo.outHi[1];
        lowOutStart = end - transOut + wo.outLo[0]; lowOutDur = wo.outLo[1];
      }
      if (isFirst) {
        hiInStart = start; hiInDur = 0.02; lowInStart = start; lowInDur = 0.02;
      } else {
        const wi = bandWindows(inType, transIn);
        hiInStart = start + wi.inHi[0]; hiInDur = wi.inHi[1];
        lowInStart = start + wi.inLo[0]; lowInDur = wi.inLo[1];
      }

      // 低频带只在过渡窗口里才需要（窗口外高低频增益相同），所以只算两小段，避免整首再分配一遍内存
      function lowWin(t0, t1) {
        const srcA = Math.round((t0 - start) * s.rate * sr);
        const srcB = Math.round((t1 - start) * s.rate * sr);
        const pre = Math.round(0.15 * sr);
        const a0 = Math.max(0, srcA - pre), a1 = Math.min(s.len, srcB + 2);
        if (a1 - a0 < 4) return null;
        const bars = splitBands(s.ch[0].subarray(a0, a1), s.ch[1].subarray(a0, a1), sr, LOW_CUT).low;
        return { arr: bars, a0, t0s: t0 * sr, t1s: t1 * sr };
      }
      const lowIn = (!isFirst && (inType === 'bassswap' || inType === 'filter')) ? lowWin(start, start + transIn) : null;
      const lowOut = (!isLast && (outType === 'bassswap' || outType === 'filter')) ? lowWin(end - transOut, end) : null;

      out.push({
        start, end,
        rate: s.rate, gain: s.gain, peak: s.peak, ch: s.ch, scale: s.scale, len: s.len,
        inFloor: isFirst ? 0 : fadeFloor, outFloor: isLast ? 0 : fadeFloor,
        lowIn, lowOut,
        hiInStart, hiInDur, hiOutStart, hiOutDur,
        lowInStart, lowInDur, lowOutStart, lowOutDur,
        effBpm: s.effBpm,
        tempoOk: s.tempoOk,
        transitionOut: transOut,
        transitionStyle: isLast ? null : tType[i],
        transitionMismatch: isLast ? false : tMismatch[i],
      });
      t = end - transOut;
    }

    // 2.5) 回声飞歌（echo out）：出歌在乐句末尾被切掉，最后 1 拍的尾音用 4 次回声延续，进歌直接进
    for (let i = 0; i < NT - 1; i++) {
      if (tType[i] !== 'echo') continue;
      const s = segs[i], a = out[i];
      const beatDur = 60 / s.effBpm;
      const sliceLenSrc = Math.min(s.len, Math.round(beatDur * s.rate * sr));
      const sliceStart = s.len - sliceLenSrc;
      const c0 = s.ch[0].subarray(sliceStart, s.len), c1 = s.ch[1].subarray(sliceStart, s.len);
      const echoDur = sliceLenSrc / (s.rate * sr);
      for (let k = 1; k <= 4; k++) {
        const st = a.end + (k - 1) * echoDur;
        const g = s.gain * Math.pow(0.55, k);
        out.push({
          start: st, end: st + echoDur,
          rate: s.rate, gain: g, peak: s.peak, ch: [c0, c1], scale: s.scale, lowIn: null, lowOut: null, len: sliceLenSrc,
          hiInStart: st, hiInDur: 0.005, hiOutStart: st + echoDur - 0.03, hiOutDur: 0.03,
          lowInStart: st, lowInDur: 0.005, lowOutStart: st + echoDur - 0.03, lowOutDur: 0.03,
          inFloor: 0, outFloor: 0,
          effBpm: s.effBpm, tempoOk: s.tempoOk, transitionOut: 0, transitionStyle: null, transitionMismatch: false,
          echoOf: i,
        });
      }
    }

    // 3) 母带余量：任意时刻各路峰值之和 <= 0.99
    let total = 0;
    for (const tr of out) if (tr.end > total) total = tr.end;
    {
      let worst = 0;
      const step = 0.01;
      const P = Math.max(1, Math.ceil(total / step));
      for (let k = 0; k < P; k++) {
        const tt = k * step;
        let sum = 0;
        for (let i = 0; i < out.length; i++) {
          const tr = out[i];
          if (tt < tr.start || tt >= tr.end) continue;
          const bg = bandGainsAt(tr, tt);
          const g = bg.hi > bg.lo ? bg.hi : bg.lo;
          sum += tr.peak * g;
        }
        if (sum > worst) worst = sum;
      }
      if (worst > 0.99) {
        const master = 0.99 / worst;
        for (const tr of out) tr.gain *= master;
      }
    }

    out.totalDuration = total;
    return { sampleRate: sr, totalDuration: total, targetBpm, tracks: out, bus };
  }

  /** 某一时刻该轨在低频带 / 高频带上的增益（已含分段增益） */
  function bandGainsAt(tr, t) {
    const inF = tr.inFloor || 0, outF = tr.outFloor || 0;
    const hi = rampFloorAt(t - tr.hiInStart, tr.hiInDur, inF) * rampFloorAt(tr.hiOutStart + tr.hiOutDur - t, tr.hiOutDur, outF);
    const lo = rampAt(t - tr.lowInStart, tr.lowInDur) * rampAt(tr.lowOutStart + tr.lowOutDur - t, tr.lowOutDur);
    return { lo: tr.gain * lo, hi: tr.gain * hi };
  }

  /** 仅高频带增益（无分频时等于总增益），保留给旧接口 */
  function trackGainAt(tr, t) {
    return bandGainsAt(tr, t).hi;
  }

  /* ---------------- 渲染 ---------------- */

  function* renderPcm16Chunks(plan, chunkFrames, startT) {
    const sr = plan.sampleRate;
    const total = Math.round(plan.totalDuration * sr);
    const CF = chunkFrames || sr;
    const tracks = plan.tracks;
    const NT = tracks.length;
    let pos = startT ? Math.max(0, Math.round(startT * sr)) : 0;
    // 总线预设：鼓点均衡（瞬态塑形）+ 软限幅
    const bus = plan.bus || 'off';
    const busCfg = bus === 'edm' ? { amt: 0.75, rel: 0.09, relSlow: 0.30 }
      : bus === 'modern' ? { amt: 0.45, rel: 0.12, relSlow: 0.36 } : null;
    const attFast = 1 - Math.exp(-1 / (0.002 * sr));           // 前闪 2ms
    const attSlow = 1 - Math.exp(-1 / (0.02 * sr));
    const relFast = busCfg ? 1 - Math.exp(-1 / (busCfg.rel * sr)) : 0; // 释放 90 / 120ms
    const relSlow = busCfg ? 1 - Math.exp(-1 / (busCfg.relSlow * sr)) : 0;
    let envFast = 0, envSlow = 0;
    while (pos < total) {
      const n = Math.min(CF, total - pos);
      const L = new Float32Array(n);
      const R = new Float32Array(n);
      for (let k = 0; k < NT; k++) {
        const tr = tracks[k];
        const s0 = Math.max(pos, Math.ceil(tr.start * sr));
        const s1 = Math.min(pos + n, Math.floor(tr.end * sr));
        if (s1 <= s0) continue;
        const c0 = tr.ch[0], c1 = tr.ch[1];
        const sc = tr.scale || 1;
        const len = tr.len;
        const rate = tr.rate;
        const tStart = tr.start * sr;
        const hiInStart = tr.hiInStart * sr, hiInDur = tr.hiInDur * sr;
        const hiOutStart = tr.hiOutStart * sr, hiOutDur = tr.hiOutDur * sr;
        const loInStart = tr.lowInStart * sr, loInDur = tr.lowInDur * sr;
        const loOutStart = tr.lowOutStart * sr, loOutEnd = (tr.lowOutStart + tr.lowOutDur) * sr, loOutDur = tr.lowOutDur * sr;
        const g0 = tr.gain;
        const LUT = SIN_LUT, LN = SIN_LUT_N;
        const inF = tr.inFloor || 0, outF = tr.outFloor || 0;
        const tEndS = tStart + len / rate;
        const edgeN = 0.012 * sr;
        for (let ss = s0; ss < s1; ss++) {
          // 高低频包络（含半叠底电平）
          let hiIn = 1, hiOut = 1, loIn = 1, loOut = 1;
          if (hiInDur > 0) { let x = (ss - hiInStart) / hiInDur; x = x <= 0 ? 0 : x >= 1 ? 1 : LUT[(x * LN) | 0]; hiIn = inF + (1 - inF) * x; }
          if (hiOutDur > 0) { let x = (hiOutStart + hiOutDur - ss) / hiOutDur; x = x <= 0 ? 0 : x >= 1 ? 1 : LUT[(x * LN) | 0]; hiOut = outF + (1 - outF) * x; }
          if (loInDur > 0) { let x = (ss - loInStart) / loInDur; loIn = x <= 0 ? 0 : x >= 1 ? 1 : LUT[(x * LN) | 0]; }
          if (loOutDur > 0) { let x = (loOutEnd - ss) / loOutDur; loOut = x <= 0 ? 0 : x >= 1 ? 1 : LUT[(x * LN) | 0]; }
          const gHi = g0 * hiIn * hiOut;
          const gLo = g0 * loIn * loOut;

          const sp = (ss - tStart) * rate;
          if (sp < 0 || sp >= len - 1) continue;
          const i0 = sp | 0;
          const fr = sp - i0;
          const j = ss - pos;
          let l = (c0[i0] + (c0[i0 + 1] - c0[i0]) * fr) * gHi;
          let r = (c1[i0] + (c1[i0 + 1] - c1[i0]) * fr) * gHi;
          // 过渡窗口内才需要低频带修正（窗口外 gLo==gHi，无需 low）
          const lw = (tr.lowIn && ss >= tr.lowIn.t0s && ss < tr.lowIn.t1s) ? tr.lowIn
            : ((tr.lowOut && ss >= tr.lowOut.t0s && ss < tr.lowOut.t1s) ? tr.lowOut : null);
          if (lw) {
            const la0 = lw.arr[0], la1 = lw.arr[1];
            const li = sp - lw.a0;
            const k = li | 0, kf = li - k;
            if (k >= 0 && k + 1 < la0.length) {
              l += (la0[k] + (la0[k + 1] - la0[k]) * kf) * (gLo - gHi);
              r += (la1[k] + (la1[k + 1] - la1[k]) * kf) * (gLo - gHi);
            }
          }
          // 轨道首尾 12ms 微淡，避免半叠起止的爆音
          let edge = Math.min(ss - tStart, tEndS - ss) / edgeN;
          if (edge < 1) { if (edge < 0) edge = 0; l *= edge; r *= edge; }
          L[j] += l * sc;
          R[j] += r * sc;
        }
      }
      if (busCfg) {
        const amt = busCfg.amt, lim = 0.92, over = 1 - lim;
        for (let i = 0; i < n; i++) {
          let l = L[i], r = R[i];
          const a = (Math.abs(l) + Math.abs(r)) * 0.5;
          envFast += (a - envFast) * (a > envFast ? attFast : relFast);
          envSlow += (a - envSlow) * (a > envSlow ? attSlow : relSlow);
          let t = (envFast - envSlow) / (envSlow + 0.03);
          if (t < -0.3) t = -0.3; else if (t > 1.2) t = 1.2;
          const g = 1 + amt * t;
          l *= g; r *= g;
          if (l > lim) l = lim + over * Math.tanh((l - lim) / over);
          else if (l < -lim) l = -lim - over * Math.tanh((-l - lim) / over);
          if (r > lim) r = lim + over * Math.tanh((r - lim) / over);
          else if (r < -lim) r = -lim - over * Math.tanh((-r - lim) / over);
          L[i] = l; R[i] = r;
        }
      }
      const chunk = new Int16Array(n * 2);
      for (let i = 0; i < n; i++) {
        let l = L[i], r = R[i];
        if (l > 1) l = 1; else if (l < -1) l = -1;
        if (r > 1) r = 1; else if (r < -1) r = -1;
        chunk[i * 2] = l < 0 ? l * 32768 : l * 32767;
        chunk[i * 2 + 1] = r < 0 ? r * 32768 : r * 32767;
      }
      pos += n;
      yield chunk;
    }
  }

  /** 生成 WAV 文件头（44 字节） */
  function wavHeader(dataBytes, sampleRate, channels) {
    const h = new ArrayBuffer(44);
    const v = new DataView(h);
    const w = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    w(0, 'RIFF');
    v.setUint32(4, 36 + dataBytes, true);
    w(8, 'WAVE');
    w(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, channels, true);
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * channels * 2, true);
    v.setUint16(32, channels * 2, true);
    v.setUint16(34, 16, true);
    w(36, 'data');
    v.setUint32(40, dataBytes, true);
    return new Uint8Array(h);
  }

  function sliceSegment(track, inSec, outSec) {
    const sr = track.sampleRate;
    const i0 = Math.max(0, Math.round(inSec * sr));
    const i1 = Math.min(track.channels[0].length, Math.round(outSec * sr));
    return [track.channels[0].subarray(i0, i1), (track.channels[1] || track.channels[0]).subarray(i0, i1)];
  }

  return {
    clamp, toMono, detectBpm, beatPeriod, snapToBeat, beatIndexAt,
    splitBands, buildPlan, bandGainsAt, trackGainAt, renderPcm16Chunks, wavHeader, sliceSegment,
  };
});
