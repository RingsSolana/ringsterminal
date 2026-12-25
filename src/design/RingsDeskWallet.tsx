// @ts-nocheck
// GENERATED from Rings Desk Wallet.dc.html (the design export). Do not edit by hand:
// export the design again and port it. Logic class below is the export's, verbatim.
"use client";
import React from "react";
import { DCLogic, css, hostStyle } from "./dc";
import "./RingsDeskWallet.css";


class Component extends DCLogic {
  state = { open: false, pending: null };
  rootRef = React.createRef(); panelRef = React.createRef();
  static OPTIONS = [{ name: 'Phantom', icon: null, installed: true }, { name: 'Solflare', icon: null, installed: true }, { name: 'Backpack', icon: null, installed: false, url: 'https://backpack.app' }];
  ws() { const p = this.props; return p.walletState || (p.wallet ? 'connected' : 'disconnected'); }
  componentDidMount() {
    this.onDoc = e => { if (!this.props.inline && this.state.open && this.rootRef.current && !this.rootRef.current.contains(e.target)) this.setState({ open: false }); };
    this.onKey = e => { if (e.key === 'Escape' && this.state.open) this.setState({ open: false }); };
    document.addEventListener('mousedown', this.onDoc); document.addEventListener('keydown', this.onKey);
    this._prevWs = this.ws();
    this.onResize = () => this.measure();
    addEventListener('resize', this.onResize); addEventListener('scroll', this.onResize, { passive: true }); this.measure();
  }
  componentWillUnmount() { document.removeEventListener('mousedown', this.onDoc); document.removeEventListener('keydown', this.onKey); removeEventListener('resize', this.onResize); removeEventListener('scroll', this.onResize); }
  measure() {
    const vw = document.documentElement.clientWidth || innerWidth, phone = vw < 700;
    const el = this.rootRef.current, top = el ? Math.round(el.getBoundingClientRect().bottom + 8) : 72;
    if (phone !== this.state.phone || (phone && top !== this.state.top)) this.setState({ phone, top });
  }
  componentDidUpdate() {
    const cur = this.ws(), prev = this._prevWs; this._prevWs = cur;
    if (prev === cur) return;
    if (cur !== 'connecting' && this.state.pending) this.setState({ pending: null });
    if (this.props.inline || !this.state.open) return;
    if ((cur === 'connected' && prev !== 'connected') || (cur === 'locked' && prev === 'connecting') || cur === 'disconnected') this.setState({ open: false });
  }
  renderVals() {
    const p = this.props, s = this.state, ws = this.ws(), inline = !!p.inline;
    const view = ws === 'connected' ? 'account' : (ws === 'locked' || ws === 'unlocking') ? 'unlock' : 'chooser';
    const busy = ws === 'connecting' || ws === 'unlocking';
    const showPanel = inline ? ws !== 'connected' : s.open;
    const alerts = p.alertsUrl === undefined ? '/alerts' : p.alertsUrl;
    const options = (p.walletOptions || Component.OPTIONS).map(o => {
      const installed = o.installed !== false, pend = ws === 'connecting' && s.pending === o.name;
      return { name: o.name, icon: o.icon || '', hasIcon: !!o.icon, noIcon: !o.icon, initial: String(o.name || '?').charAt(0),
        notInstalled: !installed, isPending: pend, showArrow: installed && !pend,
        pick: () => {
          if (!installed) { if (o.url) window.open(o.url, '_blank', 'noopener'); return; }
          this.setState({ pending: o.name }); p.onPickWallet && p.onPickWallet(o.name);
        } };
    });
    const title = view === 'account' ? 'Wallet' : view === 'unlock' ? (inline && p.title ? p.title : 'Unlock Rings') : (inline ? 'Connect a wallet to continue' : 'Connect a wallet');
    return {
      rootRef: this.rootRef, panelRef: this.panelRef,
      rootDisplay: inline ? 'block' : 'flex', showButton: !inline,
      isDisc: ws === 'disconnected', isBusy: busy, busyLabel: ws === 'unlocking' ? 'Unlocking…' : 'Connecting…', isLocked: ws === 'locked', isConn: ws === 'connected',
      wallet: p.wallet || '', dot: p.dotColor || 'var(--up)', accountAria: 'Wallet ' + (p.wallet || ''), expanded: String(!!s.open),
      clickMain: () => {
        if (ws === 'disconnected' && !s.open) p.onConnect && p.onConnect();
        this.measure();
        this.setState(x => ({ open: !x.open }));
      },
      close: () => this.setState({ open: false }),
      showPanel, panelRole: inline ? 'region' : 'dialog', panelTitle: title, canClose: !inline, titleSize: inline ? '26px' : '20px',
      ...(inline ? { pPos: 'static', pL: 'auto', pR: 'auto', pT: 'auto', pW: 'auto', pMaxW: '560px', pMaxH: 'none', pOv: 'visible' }
        : s.phone ? { pPos: 'fixed', pL: '12px', pR: '12px', pT: (s.top || 72) + 'px', pW: 'auto', pMaxW: 'none', pMaxH: 'calc(100vh - ' + ((s.top || 72) + 12) + 'px)', pOv: 'auto' }
        : { pPos: 'absolute', pL: 'auto', pR: '0px', pT: 'calc(100% + 8px)', pW: '340px', pMaxW: 'calc(100vw - 24px)', pMaxH: 'none', pOv: 'visible' }),
      pBg: inline ? 'var(--black)' : 'var(--sheet)', pBorder: inline ? '0' : '1px solid var(--rule)', pPad: inline ? '24px' : '16px', pShadow: inline ? 'none' : '0 18px 48px rgba(0,0,0,.6)',
      vChooser: view === 'chooser', vUnlock: view === 'unlock', vAccount: view === 'account' && !inline,
      options, busy: ws === 'connecting', showTest: !!p.showTestWallet,
      useTest: () => { this.setState({ pending: 'test' }); p.onUseTestWallet && p.onUseTestWallet(); },
      chooserNote: ws === 'connecting' ? 'Approve the connection in your wallet.' : 'Connecting shares your public address. It never moves funds.',
      canUnlock: ws === 'locked', unlocking: ws === 'unlocking', unlock: () => { p.onUnlock && p.onUnlock(); },
      hasAlerts: alerts != null, alertsUrl: alerts || '',
      disconnect: () => { this.setState({ open: false }); p.onDisconnect && p.onDisconnect(); },
      hasError: !!p.walletError, error: p.walletError || ''
    };
  }
}

function template(v) {
  return (<>{"\n"}{"\n"}<div ref={v.rootRef} style={css(`position:relative; display:${v.rootDisplay ?? ''}; flex-direction:column; text-align:left; font-family:Archivo,sans-serif; color:var(--bone);`)}>{"\n  "}{v.showButton ? (<>{"\n    "}{v.isDisc ? (<>{"\n      "}<button type="button" onClick={v.clickMain} aria-haspopup="dialog" aria-expanded={v.expanded} style={css("flex:none; height:40px; padding:0 18px; background:var(--ember); color:var(--black); border:0; border-radius:999px; font-size:14px; font-weight:650; white-space:nowrap; cursor:pointer; transition:background-color 240ms var(--ease-state), transform 120ms var(--ease-press);")} className="dc-ringsdeskwallet-1">{"Connect"}</button>{"\n    "}</>) : null}{"\n    "}{v.isBusy ? (<>{"\n      "}<button type="button" onClick={v.clickMain} aria-haspopup="dialog" aria-expanded={v.expanded} aria-busy="true" style={css("flex:none; height:40px; padding:0 18px; background:var(--inset); color:var(--grey); border:0; border-radius:999px; font-size:14px; font-weight:600; white-space:nowrap; cursor:pointer;")}>{v.busyLabel}</button>{"\n    "}</>) : null}{"\n    "}{v.isLocked ? (<>{"\n      "}<button type="button" onClick={v.clickMain} aria-haspopup="dialog" aria-expanded={v.expanded} style={css("flex:none; height:40px; padding:0 18px; background:transparent; color:var(--bone); border:1.5px solid var(--ember); border-radius:999px; font-size:14px; font-weight:650; white-space:nowrap; cursor:pointer; transition:background-color 240ms var(--ease-state), transform 120ms var(--ease-press);")} className="dc-ringsdeskwallet-2">{"Unlock Rings"}</button>{"\n    "}</>) : null}{"\n    "}{v.isConn ? (<>{"\n      "}<button type="button" onClick={v.clickMain} aria-haspopup="dialog" aria-expanded={v.expanded} aria-label={v.accountAria} style={css("flex:none; height:40px; padding:0 16px 0 14px; display:flex; align-items:center; gap:8px; background:var(--inset); color:var(--bone); border:1px solid var(--rule); border-radius:999px; font-family:'IBM Plex Mono',monospace; font-size:13px; white-space:nowrap; cursor:pointer; transition:border-color 240ms var(--ease-state);")} className="dc-ringsdeskwallet-3"><span style={css(`flex:none; width:8px; height:8px; border-radius:50%; background:${v.dot ?? ''};`)} />{v.wallet}</button>{"\n    "}</>) : null}{"\n  "}</>) : null}{"\n\n  "}{v.showPanel ? (<>{"\n    "}<div ref={v.panelRef} role={v.panelRole} aria-label={v.panelTitle} style={css(`position:${v.pPos ?? ''}; left:${v.pL ?? ''}; right:${v.pR ?? ''}; top:${v.pT ?? ''}; z-index:60; width:${v.pW ?? ''}; max-width:${v.pMaxW ?? ''}; max-height:${v.pMaxH ?? ''}; overflow-y:${v.pOv ?? ''}; background:${v.pBg ?? ''}; border:${v.pBorder ?? ''}; border-radius:14px; padding:${v.pPad ?? ''}; box-shadow:${v.pShadow ?? ''}; display:flex; flex-direction:column; gap:14px;`)}>{"\n      "}<div style={css("display:flex; justify-content:space-between; align-items:center; gap:12px;")}>{"\n        "}<span style={css(`font-family:Archivo,sans-serif; font-variation-settings:'wdth' 125; font-weight:400; text-transform:uppercase; line-height:1; font-size:${v.titleSize ?? ''}; color:var(--bone);`)}>{v.panelTitle}</span>{"\n        "}{v.canClose ? (<>{"\n          "}<button type="button" onClick={v.close} aria-label="Close" style={css("flex:none; width:36px; height:36px; display:flex; align-items:center; justify-content:center; background:var(--inset); border:0; border-radius:999px; color:var(--grey); cursor:pointer;")} className="dc-ringsdeskwallet-4"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" style={css("fill:none; stroke:currentColor; stroke-width:1.75; stroke-linecap:round;")}><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg></button>{"\n        "}</>) : null}{"\n      "}</div>{"\n\n      "}{v.vChooser ? (<>{"\n        "}<div role="list" style={css("display:flex; flex-direction:column; gap:6px;")}>{"\n          "}{(v.options ?? []).map((o, $index) => (<React.Fragment key={$index}>{"\n            "}<button type="button" role="listitem" onClick={o?.pick} disabled={v.busy} style={css("display:flex; align-items:center; gap:12px; min-height:52px; padding:8px 12px; background:var(--inset); border:0; border-radius:10px; color:var(--bone); text-align:left; cursor:pointer; transition:background-color 240ms var(--ease-state);")} className="dc-ringsdeskwallet-5">{"\n              "}{o?.hasIcon ? (<><img src={o?.icon} alt="" style={css("flex:none; width:28px; height:28px; border-radius:8px;")} /></>) : null}{"\n              "}{o?.noIcon ? (<><span aria-hidden="true" style={css("flex:none; width:28px; height:28px; border-radius:8px; background:var(--rule); display:flex; align-items:center; justify-content:center; font-size:13px; font-weight:650;")}>{o?.initial}</span></>) : null}{"\n              "}<span style={css("flex:1 1 auto; min-width:0; font-size:15px; font-weight:600;")}>{o?.name}</span>{"\n              "}{o?.notInstalled ? (<><span style={css("flex:none; font-size:13px; color:var(--grey);")}>{"Not installed ↗"}</span></>) : null}{"\n              "}{o?.isPending ? (<><span style={css("flex:none; font-size:13px; color:var(--grey);")}>{"Connecting…"}</span></>) : null}{"\n              "}{o?.showArrow ? (<><span style={css("flex:none; width:28px; height:28px; border-radius:50%; display:flex; align-items:center; justify-content:center; background:var(--black);")}><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" style={css("fill:none; stroke:var(--bone); stroke-width:2; stroke-linecap:round; stroke-linejoin:round;")}><path d="M7 17 17 7" /><path d="M8 7h9v9" /></svg></span></>) : null}{"\n            "}</button>{"\n          "}</React.Fragment>))}{"\n          "}{v.showTest ? (<>{"\n            "}<button type="button" role="listitem" onClick={v.useTest} disabled={v.busy} style={css("display:flex; align-items:center; gap:12px; min-height:52px; padding:8px 12px; background:transparent; border:1px dashed var(--rule); border-radius:10px; color:var(--bone); text-align:left; cursor:pointer;")} className="dc-ringsdeskwallet-6">{"\n              "}<span aria-hidden="true" style={css("flex:none; width:28px; height:28px; border-radius:8px; border:1px solid var(--rule); display:flex; align-items:center; justify-content:center; font-family:'IBM Plex Mono',monospace; font-size:11px; color:var(--open);")}>{"T"}</span>{"\n              "}<span style={css("flex:1 1 auto; min-width:0; font-size:15px; font-weight:600;")}>{"Devnet test wallet (this tab)"}</span>{"\n              "}<span style={css("flex:none; height:24px; display:inline-flex; align-items:center; padding:0 9px; border-radius:999px; font-family:'IBM Plex Mono',monospace; font-size:11px; color:var(--open); background:var(--open-tint);")}>{"Devnet"}</span>{"\n            "}</button>{"\n          "}</>) : null}{"\n        "}</div>{"\n        "}<span style={css("font-size:13px; line-height:1.5; color:var(--grey);")}>{v.chooserNote}</span>{"\n      "}</>) : null}{"\n\n      "}{v.vUnlock ? (<>{"\n        "}<p style={css("margin:0; font-size:15px; line-height:1.55; color:var(--bone); text-wrap:pretty;")}>{"Your wallet signs a message that unlocks your Rings keys in this browser, and a sign-in the first time. Nothing moves funds. This browser stays unlocked for 7 days, or until you disconnect."}</p>{"\n        "}{v.canUnlock ? (<>{"\n          "}<button type="button" onClick={v.unlock} style={css("height:48px; padding:0 22px; background:var(--ember); color:var(--black); border:0; border-radius:999px; font-size:15px; font-weight:650; cursor:pointer; transition:background-color 240ms var(--ease-state), transform 120ms var(--ease-press);")} className="dc-ringsdeskwallet-7">{"Unlock"}</button>{"\n        "}</>) : null}{"\n        "}{v.unlocking ? (<>{"\n          "}<button type="button" disabled="" aria-busy="true" style={css("height:48px; padding:0 22px; background:var(--inset); color:var(--grey); border:0; border-radius:999px; font-size:15px; font-weight:600; cursor:default;")}>{"Unlocking…"}</button>{"\n          "}<span aria-live="polite" style={css("font-size:13px; color:var(--grey);")}>{"Approve both messages in your wallet."}</span>{"\n        "}</>) : null}{"\n      "}</>) : null}{"\n\n      "}{v.vAccount ? (<>{"\n        "}<div style={css("display:flex; align-items:center; gap:10px; min-height:52px; padding:0 14px; background:var(--inset); border-radius:10px;")}>{"\n          "}<span style={css(`flex:none; width:8px; height:8px; border-radius:50%; background:${v.dot ?? ''};`)} />{"\n          "}<span style={css("font-family:'IBM Plex Mono',monospace; font-size:14px; color:var(--bone); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;")}>{v.wallet}</span>{"\n        "}</div>{"\n        "}{v.hasAlerts ? (<>{"\n          "}<a href={v.alertsUrl} onClick={v.close} style={css("display:flex; align-items:center; justify-content:space-between; gap:12px; min-height:48px; padding:0 8px 0 14px; border-radius:10px; background:var(--inset); color:var(--bone); font-size:15px; font-weight:600; transition:background-color 240ms var(--ease-state);")} className="dc-ringsdeskwallet-8">{"Telegram alerts"}<span style={css("flex:none; width:28px; height:28px; border-radius:50%; display:flex; align-items:center; justify-content:center; background:var(--black);")}><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" style={css("fill:none; stroke:var(--bone); stroke-width:2; stroke-linecap:round; stroke-linejoin:round;")}><path d="M7 17 17 7" /><path d="M8 7h9v9" /></svg></span></a>{"\n        "}</>) : null}{"\n        "}<button type="button" onClick={v.disconnect} style={css("height:44px; padding:0 16px; background:transparent; color:var(--bone); border:1px solid #3A3A3A; border-radius:999px; font-size:14px; font-weight:600; cursor:pointer; transition:border-color 240ms var(--ease-state);")} className="dc-ringsdeskwallet-9">{"Disconnect"}</button>{"\n      "}</>) : null}{"\n\n      "}{v.hasError ? (<>{"\n        "}<p role="alert" style={css("margin:0; font-size:14px; line-height:1.5; color:var(--danger);")}>{v.error}</p>{"\n      "}</>) : null}{"\n    "}</div>{"\n  "}</>) : null}{"\n"}</div>{"\n"}</>);
}
Component.template = template;

const DEFAULTS = {"walletState":"connected","wallet":"9pQe…Lm2D","walletOptions":[{"name":"Phantom","icon":null,"installed":true},{"name":"Solflare","icon":null,"installed":true},{"name":"Backpack","icon":null,"installed":false,"url":"https://backpack.app"}],"showTestWallet":true,"walletError":null,"alertsUrl":"/alerts","inline":false,"title":"Unlock Rings","dotColor":"var(--up)"};
export default function RingsDeskWallet(props) {
  return <Component {...DEFAULTS} {...props} />;
}

/** For wiring real data: subclass and override renderVals() (call super.renderVals() and replace sample values only). */
export { Component as RingsDeskWalletDesign, DEFAULTS as RingsDeskWalletDefaults, template as RingsDeskWalletTemplate };
