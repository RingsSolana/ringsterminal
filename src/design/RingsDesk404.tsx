// @ts-nocheck
// GENERATED from Rings Desk 404.dc.html (the design export). Do not edit by hand:
// export the design again and port it. Logic class below is the export's, verbatim.
"use client";
import React from "react";
import { DCLogic, css, hostStyle } from "./dc";
import "./RingsDesk404.css";
import RingsDeskHeaderPort from "./RingsDeskHeader";
import RingsDeskFooterPort from "./RingsDeskFooter";

class Component extends DCLogic {
  state = { w: 1440 };
  root = React.createRef();
  v(k) { const x = this.props[k]; return x === undefined ? Component.D[k] : x; }
  componentDidMount() {
    this.reduced = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
    this.onResize = () => { const w = document.documentElement.clientWidth || innerWidth; if (w !== this.state.w) this.setState({ w }); };
    addEventListener('resize', this.onResize); this.onResize(); if (window.ResizeObserver) { this.ro = new ResizeObserver(() => this.onResize()); this.ro.observe(document.documentElement); } requestAnimationFrame(() => this.onResize());
    this.anim();
  }
  componentDidUpdate() { this.anim(); }
  componentWillUnmount() { removeEventListener('resize', this.onResize); this.ro && this.ro.disconnect(); clearTimeout(this._wst); }
  anim() {
    const R = this.root.current; if (!R || this.reduced) return;
    const once = (sel, fn) => R.querySelectorAll(sel + ':not([data-anim])').forEach(el => { el.setAttribute('data-anim', '1'); fn(el); });
    once('[data-spin]', el => { const s = +el.getAttribute('data-spin'); el.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(' + (s > 0 ? 360 : -360) + 'deg)' }], { duration: Math.abs(s) * 1000, iterations: Infinity }); });
    once('[data-breathe]', el => el.animate([{ opacity: 0.35 }, { opacity: 0.95 }, { opacity: 0.35 }], { duration: 4200, iterations: Infinity, easing: 'ease-in-out' }));
    once('[data-draw]', el => { const L = el.getTotalLength ? el.getTotalLength() : 0; if (!L) return; el.style.strokeDasharray = L; el.animate([{ strokeDashoffset: L }, { strokeDashoffset: 0 }], { duration: 1600, easing: 'cubic-bezier(0.4,0,0.2,1)', fill: 'backwards' }); });
  }
  base() {
    const p = this.props, s = this.state, sim = s.wsim;
    const wallet = sim ? sim.w : this.v('wallet');
    const st = sim ? sim.s : (this.v('walletState') || (wallet ? 'connected' : 'disconnected'));
    const set = (a, w) => this.setState({ wsim: { s: a, w: w === undefined ? wallet : w } });
    const later = (ms, f) => { clearTimeout(this._wst); this._wst = setTimeout(f, ms); };
    return {
      root: this.root, noCur: null,
      homeUrl: this.v('homeUrl'), launchUrl: this.v('launchUrl'), dexUrl: this.v('dexUrl'), alertsUrl: this.v('alertsUrl'), network: this.v('network'),
      wsState: st, wsWallet: wallet == null ? null : wallet, wsOptions: this.v('walletOptions'), wsTestRaw: this.v('showTestWallet'), wsError: this.v('walletError'),
      wsConnect: () => { p.onConnect && p.onConnect(); },
      wsPick: n => { if (p.onPickWallet) return p.onPickWallet(n); set('connecting', null); later(700, () => set('locked', '9pQe…Lm2D')); },
      wsTestUse: () => { if (p.onUseTestWallet) return p.onUseTestWallet(); set('connecting', null); later(500, () => set('locked', 'TeSt…dEv1')); },
      wsUnlock: () => { if (p.onUnlock) return p.onUnlock(); set('unlocking'); later(800, () => set('connected')); },
      wsDisconnect: () => { if (p.onDisconnect) return p.onDisconnect(); set('disconnected', null); }
    };
  }
  static bp(R, a, n, ph) { const N = n * 14; let d = ''; for (let i = 0; i <= N; i++) { const t = i / N * 6.2831853, r = R + a * Math.sin(n * t + ph); d += (i ? 'L' : 'M') + (r * Math.cos(t)).toFixed(2) + ' ' + (r * Math.sin(t)).toFixed(2); } return d + 'Z'; }
  static mark(id) {
    const h = React.createElement, D = 58, sw = 2.6, bg = '#1A1311', col = 'var(--ember)', Y = Math.sqrt(10000 - D * D), spin = 140;
    const s1 = Component.bp(100, 7.6, 46, 0), s2 = Component.bp(100, 7.6, 46, Math.PI);
    const ln = (k, d, st, w, op, draw) => h('path', { key: k, d, 'data-draw': draw ? '1' : undefined, style: { fill: 'none', stroke: st, strokeWidth: w, strokeLinejoin: 'round', strokeOpacity: op == null ? 1 : op } });
    const ring = (k, side, halo) => h('g', { key: k, transform: 'translate(' + (side === 'l' ? -D : D) + ' 0)' }, h('g', { 'data-spin': side === 'l' ? spin : -spin, style: { transformBox: 'fill-box', transformOrigin: 'center' } }, [halo && ln('h1', s1, bg, sw * 2.3), halo && ln('h2', s2, bg, sw * 2.3), ln('a', s1, col, sw, 1, !halo), ln('b', s2, col, sw, 0.82, !halo)]));
    return h('svg', { viewBox: '-172 -116 344 232', width: '100%', height: '100%', 'aria-hidden': 'true', focusable: 'false', style: { display: 'block', overflow: 'visible' } }, [
      h('defs', { key: 'd' }, [h('filter', { key: 'f', id: id + 'f', x: '-40%', y: '-40%', width: '180%', height: '180%' }, h('feGaussianBlur', { stdDeviation: 12 })), h('clipPath', { key: 't', id: id + 't' }, h('circle', { cx: 0, cy: -Y, r: 20 })), h('clipPath', { key: 'b', id: id + 'b' }, h('circle', { cx: 0, cy: Y, r: 20 }))]),
      h('g', { key: 'glow', 'data-breathe': '1', style: { filter: 'url(#' + id + 'f)' } }, [h('circle', { key: 1, cx: -D, r: 100, style: { fill: 'none', stroke: col, strokeWidth: 18, opacity: 0.3 } }), h('circle', { key: 2, cx: D, r: 100, style: { fill: 'none', stroke: col, strokeWidth: 18, opacity: 0.3 } })]),
      ring('L', 'l'), ring('R', 'r'),
      h('g', { key: 'ct', clipPath: 'url(#' + id + 't)' }, ring('Rt', 'r', true)), h('g', { key: 'cb', clipPath: 'url(#' + id + 'b)' }, ring('Lb', 'l', true))
    ]);
  }
  renderVals() {
    const w = this.state.w, phone = w < 700, split = w >= 900;
    if (!Component._m) Component._m = Component.mark('nf');
    const path = this.v('path'), ps = path == null ? '' : String(path);
    return {
      ...this.base(),
      mark: Component._m, cols: split ? 'minmax(0,1fr) minmax(0,1.1fr)' : 'minmax(0,1fr)', markW: split ? 'min(100%,520px)' : phone ? 'min(100%,280px)' : 'min(100%,380px)',
      line: ps ? '404 · ' + ps : '404', pathTitle: ps, btnDir: phone ? 'column' : 'row'
    };
  }
}
Component.D = {
  homeUrl: 'https://rings.run', launchUrl: 'https://launch.rings.run', dexUrl: 'https://dex.rings.run', alertsUrl: '/alerts',
  network: 'devnet', walletState: 'connected', wallet: '9pQe…Lm2D', showTestWallet: true, walletError: null,
  walletOptions: [{ name: 'Phantom', icon: null, installed: true }, { name: 'Solflare', icon: null, installed: true }, { name: 'Backpack', icon: null, installed: false, url: 'https://backpack.app' }],
  path: '/deal/r-9999'
};

function template(v) {
  return (<>{"\n"}{"\n"}<div ref={v.root} style={css("min-height:100vh; display:flex; flex-direction:column; background:var(--black); color:var(--bone); overflow-x:clip;")}>{"\n\n"}<div style={hostStyle(css("position:relative; z-index:40;"))}><RingsDeskHeaderPort {...{"current": v.noCur, "homeUrl": v.homeUrl, "launchUrl": v.launchUrl, "dexUrl": v.dexUrl, "alertsUrl": v.alertsUrl, "network": v.network, "walletState": v.wsState, "wallet": v.wsWallet, "walletOptions": v.wsOptions, "showTestWallet": v.wsTestRaw, "walletError": v.wsError, "onConnect": v.wsConnect, "onPickWallet": v.wsPick, "onUseTestWallet": v.wsTestUse, "onUnlock": v.wsUnlock, "onDisconnect": v.wsDisconnect}}></RingsDeskHeaderPort></div>{"\n\n"}<main style={css("flex:1; width:100%; max-width:1440px; margin:0 auto; padding:4px clamp(12px,2.4vw,32px) 0; display:flex; flex-direction:column;")}>{"\n  "}<section data-screen-label="01 Not found" aria-labelledby="nf-h" style={css(`flex:1; min-height:min(640px, calc(100vh - 200px)); position:relative; overflow:hidden; display:grid; grid-template-columns:${v.cols ?? ''}; align-items:center; align-content:center; gap:clamp(24px,4vw,64px); padding:clamp(24px,4vw,64px); border-radius:14px; background:radial-gradient(60% 70% at 22% 55%, rgba(232,65,37,.22), rgba(232,65,37,.04) 60%, rgba(232,65,37,0) 80%), var(--sheet);`)}>{"\n    "}<div aria-hidden="true" style={css("min-width:0; display:flex; justify-content:center;")}>{"\n      "}<span style={css(`display:block; width:${v.markW ?? ''}; aspect-ratio:344 / 232;`)}>{v.mark}</span>{"\n    "}</div>{"\n    "}<div style={css("min-width:0; display:flex; flex-direction:column; align-items:flex-start; gap:18px;")}>{"\n      "}<span title={v.pathTitle} style={css("max-width:100%; display:inline-flex; align-items:center; gap:8px; height:28px; padding:0 12px; border-radius:999px; background:rgba(14,14,14,.6); font-family:'IBM Plex Mono',monospace; font-size:12px; color:var(--grey);")}><span style={css("min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;")}>{v.line}</span></span>{"\n      "}<h1 id="nf-h" style={css("margin:0; font-family:Archivo,sans-serif; font-variation-settings:'wdth' 125; font-weight:300; text-transform:uppercase; line-height:0.9; font-size:clamp(40px,5.2vw,84px); text-wrap:balance;")}>{"This page isn't sealed."}</h1>{"\n      "}<p style={css("margin:0; max-width:44ch; font-size:17px; line-height:1.55; color:var(--grey); text-wrap:pretty;")}>{"There's nothing at this address. The link may be wrong, or the page has moved."}</p>{"\n      "}<div style={css(`align-self:stretch; display:flex; flex-direction:${v.btnDir ?? ''}; flex-wrap:wrap; gap:8px; margin-top:6px;`)}>{"\n        "}<a href="/" style={css("display:inline-flex; align-items:center; justify-content:space-between; gap:8px; height:52px; padding:0 8px 0 22px; border-radius:999px; background:var(--ember); color:var(--black); font-size:15px; font-weight:650; white-space:nowrap; transition:background-color 240ms var(--ease-state), transform 120ms var(--ease-press);")} className="dc-ringsdesk404-1">{"See open blocks"}<span style={css("width:36px; height:36px; border-radius:50%; display:flex; align-items:center; justify-content:center; background:var(--black); color:var(--bone);")}><svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" style={css("fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round;")}><path d="M7 17 17 7" /><path d="M8 7h9v9" /></svg></span></a>{"\n        "}<a href="/how-it-works" style={css("display:inline-flex; align-items:center; justify-content:center; height:52px; padding:0 22px; border:1px solid #3A3A3A; border-radius:999px; font-size:15px; font-weight:600; white-space:nowrap; transition:border-color 240ms var(--ease-state);")} className="dc-ringsdesk404-2">{"How it works"}</a>{"\n      "}</div>{"\n    "}</div>{"\n  "}</section>{"\n"}</main>{"\n"}<RingsDeskFooterPort {...{"launchUrl": v.launchUrl, "dexUrl": v.dexUrl}}></RingsDeskFooterPort>{"\n"}</div>{"\n"}</>);
}
Component.template = template;

const DEFAULTS = {"homeUrl":"https://rings.run","launchUrl":"https://launch.rings.run","dexUrl":"https://dex.rings.run","alertsUrl":"/alerts","network":"devnet","walletState":"connected","wallet":"9pQe…Lm2D","walletOptions":[{"name":"Phantom","icon":null,"installed":true},{"name":"Solflare","icon":null,"installed":true},{"name":"Backpack","icon":null,"installed":false,"url":"https://backpack.app"}],"showTestWallet":true,"walletError":null,"path":"/deal/r-9999"};
export default function RingsDesk404(props) {
  return <Component {...DEFAULTS} {...props} />;
}

/** For wiring real data: subclass and override renderVals() (call super.renderVals() and replace sample values only). */
export { Component as RingsDesk404Design, DEFAULTS as RingsDesk404Defaults, template as RingsDesk404Template };
