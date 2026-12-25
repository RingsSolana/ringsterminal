// @ts-nocheck
// changed after the export: GitHub's and X's own logos
// GENERATED from Rings Curve Desk Fee.dc.html (the design export). Do not edit by hand:
// export the design again and port it. Logic class below is the export's, verbatim.
"use client";
import React from "react";
import { DCLogic, css, hostStyle, styleOf } from "./dc";
import "./RingsCurveDeskFee.css";


// Icons based on Lucide (lucide.dev), ISC License, Copyright (c) Lucide Icons and Contributors.
class Component extends DCLogic {
  root = React.createRef();
  static DEF = { rewardsTo: 'holders', rewardsPart: '0.7%', tip: 'Each trade pays 1.5%: 0.8% to Rings, 0.7% to its stakers.' };
  v(k) { const x = this.props[k]; return x === undefined ? Component.DEF[k] : x; }

  // The row under the badge is one link. The badge sits above it so its tooltip shows, and hands every click on to that link, modifier keys too.
  onHit = e => {
    const R = this.el; if (!R) return;
    const under = document.elementsFromPoint(e.clientX, e.clientY).find(n => !R.contains(n) && n.closest('a[href]')), a = under && under.closest('a[href]');
    if (!a || a.contains(R)) return;
    e.stopPropagation();
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window, clientX: e.clientX, clientY: e.clientY, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey }));
  };
  listen(R) { if (R === this.el) return; if (this.el) this.el.removeEventListener('click', this.onHit); this.el = R; if (R) R.addEventListener('click', this.onHit); }
  componentDidMount() { this.listen(this.root.current); }
  componentDidUpdate() { this.listen(this.root.current); }
  componentWillUnmount() { this.listen(null); }
  renderVals() {
    const to = this.v('rewardsTo'), part = this.v('rewardsPart');
    return { root: this.root, to, part, tip: this.v('tip'), toStakers: to === 'holders', toCreator: to === 'creator', toRedirect: to === 'redirect', toWallet: to === 'wallet', toGithub: to === 'github', toX: to === 'x', toFloor: to === 'floor', toLoans: to === 'loans', show: !!part && ['holders', 'creator', 'redirect', 'wallet', 'github', 'x', 'floor', 'loans'].includes(to) };
  }
}

function template(v) {
  return (<>{"\n"}{"\n"}{v.show ? (<><span ref={v.root} className="df-chip" data-to={v.to} role="img" aria-label={v.tip} title={v.tip}>{v.toStakers ? (<><svg viewBox="1 1 22 22" aria-hidden="true" style={css("flex:none; display:block; width:12px; height:12px; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; stroke:var(--up);")}><circle cx="15.5" cy="8.5" r="6.5" /><path d="M15.5 7v3" /><path d="M14.78 17.17A6.5 6.5 0 1 1 6.83 9.22" /></svg></>) : null}{v.toCreator ? (<><svg viewBox="2 2 20 20" aria-hidden="true" style={css("flex:none; display:block; width:12px; height:12px; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round; stroke:var(--bone);")}><path d="M6 12.65c0-.457-.316-.844-.727-1.041A4 4 0 0 1 7.52 4.034a1.53 1.53 0 0 0 1.367-.547 4 4 0 0 1 6.225 0 1.53 1.53 0 0 0 1.367.547 4 4 0 0 1 2.248 7.575c-.411.197-.727.584-.727 1.04V19a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2z" /><path d="M6 16h12" /></svg></>) : null}{v.toRedirect ? (<><svg viewBox="1 1 22 22" aria-hidden="true" style={css("flex:none; display:block; width:12px; height:12px; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; stroke:var(--bone);")}><path d="M22 12A10 10 0 1 1 12 2" /><path d="M22 2 12 12" /><path d="M16 2h6v6" /></svg></>) : null}{v.toWallet ? (<><svg data-mark="wallet" viewBox="1 1 22 22" aria-hidden="true" focusable="false" style={css("flex:none; display:block; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round;")}><path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" /><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" /></svg></>) : null}{v.toGithub ? (<><svg data-mark="github" viewBox="0 0 24 24" aria-hidden="true" focusable="false" style={css("flex:none; display:block; fill:currentColor;")}><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" /></svg></>) : null}{v.toX ? (<><svg data-mark="x" viewBox="1 1 22 22" aria-hidden="true" focusable="false" style={css("flex:none; display:block; fill:currentColor;")}><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" /></svg></>) : null}{v.toFloor ? (<><svg viewBox="1 1 22 22" aria-hidden="true" style={css("flex:none; display:block; width:12px; height:12px; fill:none; stroke:#8AB4F8; stroke-width:2; stroke-linecap:round; stroke-linejoin:round;")}><path d="M12 17V5" /><path d="m7 10 5-5 5 5" /><path d="M5 20h14" /></svg></>) : null}{v.toLoans ? (<><svg viewBox="1 1 22 22" aria-hidden="true" style={css("flex:none; display:block; width:12px; height:12px; fill:none; stroke:#8AB4F8; stroke-width:2; stroke-linecap:round; stroke-linejoin:round;")}><circle cx="7.5" cy="15.5" r="5.5" /><path d="m21 2-9.6 9.6" /><path d="m15.5 7.5 3 3L22 7l-3-3" /></svg></>) : null}<span className="df-m">{v.part}</span></span></>) : null}{"\n"}</>);
}
Component.template = template;

const DEFAULTS = {"rewardsTo":"holders","rewardsPart":"0.7%","tip":"Each trade pays 1.5%: 0.8% to Rings, 0.7% to its stakers.","fee":"1.5%","opening":false,"feeAfter":"","ringsPart":"0.8%"};
export default function RingsCurveDeskFee(props) {
  return <Component {...DEFAULTS} {...props} />;
}

/** For wiring real data: subclass and override renderVals() (call super.renderVals() and replace sample values only). */
export { Component as RingsCurveDeskFeeDesign, DEFAULTS as RingsCurveDeskFeeDefaults, template as RingsCurveDeskFeeTemplate };
