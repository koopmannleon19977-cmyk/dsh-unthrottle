/**
 * The page stylesheet (DSH theme tokens only) and the theme hint the mount reports carry.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { useRef } from './runtime.js'

export const CSS = `
.ut-root{display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary);}
.ut-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;}
.ut-title{font-size:15px;font-weight:600;}
.ut-sub{font-size:12px;color:var(--dsw-alias-label-secondary);}
.ut-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));grid-auto-flow:row dense;gap:8px;}
.ut-card{font:inherit;text-align:left;color:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px 12px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:4px;min-width:0;transition:border-color .12s;}
.ut-card:hover{border-color:var(--dsw-alias-border-l2);}
.ut-card:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}
.ut-card[aria-expanded="true"]{border-color:var(--dsw-alias-brand-primary);}
.ut-detail{grid-column:1/-1;border:1px solid var(--dsw-alias-brand-primary);border-radius:10px;padding:14px 16px;background:var(--dsw-alias-bg-layer-2);display:flex;flex-direction:column;gap:12px;}
.ut-detail-head{display:flex;align-items:center;justify-content:space-between;gap:8px;}
.ut-fields{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px;font-size:12px;}
.ut-fields>dt{color:var(--dsw-alias-label-secondary);}
.ut-fields>dd{margin:0;min-width:0;overflow-wrap:anywhere;}
.ut-input{font:inherit;font-size:12px;flex:1 1 260px;min-width:0;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);}
.ut-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}
.ut-code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);overflow-x:auto;white-space:nowrap;flex:1 1 260px;min-width:0;}
.ut-note{font-size:12px;color:var(--dsw-alias-label-secondary);}
.ut-warn{font-size:12px;color:var(--dsw-alias-state-warn-primary);}
.ut-ok{font-size:12px;color:var(--dsw-alias-state-success-primary);}
.ut-link{color:var(--dsw-alias-brand-primary);}
.ut-check{display:inline-flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;}
.ut-close{font:inherit;font-size:16px;line-height:1;padding:2px 8px;border-radius:8px;border:1px solid transparent;background:none;color:var(--dsw-alias-label-secondary);cursor:pointer;}
.ut-close:hover{border-color:var(--dsw-alias-border-l2);}
.ut-close:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}
.ut-card[data-state="blocked"]{border-color:var(--dsw-alias-state-error-primary);}
.ut-card[data-state="live"]{border-color:var(--dsw-alias-state-success-primary);}
.ut-name{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.ut-meta{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.ut-tag{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:1px 8px;font-size:11px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:nowrap;}
.ut-tag[data-tone="ok"]{color:var(--dsw-alias-state-success-primary);border-color:currentColor;}
.ut-tag[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary);border-color:currentColor;}
.ut-tag[data-tone="bad"]{color:var(--dsw-alias-state-error-primary);border-color:currentColor;}
.ut-turn{display:flex;gap:6px;align-items:center;margin:4px 0;font-size:12px;}
.ut-signin{display:flex;flex-direction:column;gap:6px;}
.ut-accounts{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px;}
.ut-btn-primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);font-weight:600;}
.ut-usercode{font-size:15px;letter-spacing:.08em;font-weight:600;}
.ut-ok{font-size:12px;color:var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary));}
.ut-roi .ut-row{gap:10px;}
.ut-roi-name{min-width:90px;}
.ut-model-warn{color:var(--dsw-alias-state-warn-primary);}
.ut-quota-notice{position:fixed;left:50%;bottom:120px;transform:translateX(-50%);z-index:1000;display:flex;flex-direction:column;gap:6px;max-width:520px;padding:12px 14px;border-radius:10px;border:1px solid var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}
.ut-model-label{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.ut-model-serving{color:var(--dsw-alias-label-secondary);}
.ut-model-warm{color:var(--dsw-alias-label-secondary);}
.ut-tag[data-tone="idle"]{color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l2);border-style:dashed;}
.ut-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.ut-btn{font:inherit;font-size:12px;padding:4px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;}
.ut-btn:hover{border-color:var(--dsw-alias-brand-primary);}
.ut-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}
.ut-btn[disabled]{opacity:.6;cursor:default;}
.ut-section{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:8px;}
.ut-chain{display:flex;gap:6px;flex-wrap:wrap;align-items:center;}
.ut-bar{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;}
.ut-bar>span{display:block;height:100%;background:var(--dsw-alias-brand-primary);}
.ut-bar[data-warn="1"]>span{background:var(--dsw-alias-state-warn-primary);}
.ut-window{display:flex;flex-direction:column;gap:3px;}
.ut-none{font-size:12px;color:var(--dsw-alias-label-secondary);}
.ut-error{font-size:12px;color:var(--dsw-alias-state-error-primary);}
.ut-health{display:flex;flex-direction:column;gap:1px;font-size:11px;min-width:0;}
.ut-health-values{color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.ut-health-warn{font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
`

/** A short identifier from whatever the page hands over; values never leave. */
function shortId(value) {
  const text = String(value === undefined || value === null ? '' : value).trim().split(/\s+/)[0]
  return /^[a-z0-9-]{1,32}$/i.test(text) ? text : undefined
}

/** The theme the document itself carries, as a fallback. */
export function documentTheme() {
  try {
    return shortId(document.documentElement.dataset.theme || document.documentElement.className)
  } catch {
    return undefined
  }
}

/** Slot pages may hand their theme store in; the document stays the fallback. */
const noSlotTheme = () => undefined
export function useSlotTheme(props) {
  // Frozen at the first render: switching between the slot's hook and the
  // no-op later would change the number of hooks this component calls.
  const frozen = useRef(undefined)
  if (frozen.current === undefined) frozen.current = props && typeof props.useTheme === 'function' ? props.useTheme : noSlotTheme
  return shortId(frozen.current(state => state && state.active && state.active.colorScheme))
}
