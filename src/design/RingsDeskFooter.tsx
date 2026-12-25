// @ts-nocheck
// GENERATED from Rings Desk Footer.dc.html (the design export). Do not edit by hand:
// export the design again and port it. Logic class below is the export's, verbatim.
"use client";
import React from "react";
import { DCLogic, css, hostStyle } from "./dc";
import "./RingsDeskFooter.css";


class Component extends DCLogic {
  v(k) { const x = this.props[k]; return x === undefined ? Component.D[k] : x; }
  renderVals() {
    const launch = this.v('launchUrl'), dex = this.v('dexUrl');
    const ext = [launch != null && { label: 'Launch', href: launch }, dex != null && { label: 'DEX', href: dex }].filter(Boolean);
    const FOOT = [['How it works', '/how-it-works'], ['Disclosures', '/disclosures'], ['Terms', '/terms'], ['Program addresses', '/how-it-works#trust'], ['Updates', '/updates']];
    return { foot: FOOT.map(([label, href]) => ({ label, href })).concat(ext, [{ label: 'Status', href: '/how-it-works' }]) };
  }
}
Component.D = { launchUrl: 'https://launch.rings.run', dexUrl: 'https://dex.rings.run' };

function template(v) {
  return (<>{"\n"}{"\n"}<div style={css("max-width:1440px; margin:0 auto; padding:12px clamp(12px,2.4vw,32px);")}>{"\n"}<footer data-screen-label="Footer" style={css("padding:clamp(20px,2.2vw,28px); border-radius:14px; background:#121212; border:1px solid #1F1F1F; display:flex; flex-wrap:wrap; align-items:center; gap:14px 24px;")}>{"\n    "}<span style={css("display:flex; align-items:center; gap:10px;")}><span style={css("position:relative; display:block; width:24px; height:24px; overflow:hidden; flex:none;")}><img src="/design/assets/rings-mark.png" alt="" style={css("position:absolute; left:-2px; top:-2px; width:28px; height:28px;")} /></span><span style={css("display:inline-flex; align-items:center; height:22px; padding:0 9px; border-radius:999px; background:var(--ember); color:var(--black); font-family:'IBM Plex Mono',monospace; font-size:11px;")}>{"OTC"}</span></span>{"\n    "}<nav aria-label="Footer" style={css("display:flex; flex-wrap:wrap; gap:4px;")}>{"\n      "}{(v.foot ?? []).map((f, $index) => (<React.Fragment key={$index}><a href={f?.href} style={css("display:inline-flex; align-items:center; height:36px; padding:0 12px; border-radius:999px; font-size:14px; color:var(--grey);")} className="dc-ringsdeskfooter-1">{f?.label}</a></React.Fragment>))}{"\n      "}<a href="https://x.com/Ringssol" target="_blank" rel="noopener noreferrer" style={css("display:inline-flex; align-items:center; height:36px; padding:0 12px; border-radius:999px; font-size:14px; color:var(--grey);")} className="dc-ringsdeskfooter-2">{"X"}</a>{"\n    "}</nav>{"\n    "}<span style={css("margin-left:auto; font-size:13px; color:var(--grey);")}>{"Independent · not affiliated with Helius"}</span>{"\n  "}</footer>{"\n"}</div>{"\n"}</>);
}
Component.template = template;

const DEFAULTS = {"launchUrl":"https://launch.rings.run","dexUrl":"https://dex.rings.run"};
export default function RingsDeskFooter(props) {
  return <Component {...DEFAULTS} {...props} />;
}

/** For wiring real data: subclass and override renderVals() (call super.renderVals() and replace sample values only). */
export { Component as RingsDeskFooterDesign, DEFAULTS as RingsDeskFooterDefaults, template as RingsDeskFooterTemplate };
