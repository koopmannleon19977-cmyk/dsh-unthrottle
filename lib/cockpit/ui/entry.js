/**
 * The client object the factory returns: dictionaries, styles and every slot registration.
 *
 * A client module: see scripts/build-client.mjs for how the modules join
 * into client.js and why.
 */
import { PACKAGE, NS } from './runtime.js'
import { de, en } from './locale.js'
import { CSS } from './theme.js'
import { guarded } from './report.js'
import { Cockpit } from './cockpit.js'
import { pollServing, selection, claimsQuota } from './serving.js'
import { QuotaNotice } from './quota-notice.js'
import { ModelLabel } from './model-label.js'
import { TurnTag } from './turn-tag.js'
import { TitleBadges, HeadActions } from './page-head.js'

export const client = {
  // `theme` is read through the slot's useTheme standard prop on 0.2.3 and
  // through the injected source on 0.2.2; the service exists in both.
  inject: ['slots', 'locale', 'theme'],
  apply(ctx) {
    ctx.effect(() => ctx.locale.register(NS, { de, en }), 'dsh-unthrottle: dictionaries')
    ctx.effect(() => {
      const tag = document.createElement('style')
      tag.dataset.plugin = PACKAGE
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => tag.remove()
    }, 'dsh-unthrottle: styles')

    const t = ctx.locale.bind(NS)

    // The bundle's own page: this key is dispatched only for our package.
    ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
      name: 'plugins.bundle.config',
      key: PACKAGE,
      locale: NS
    }, guarded('plugins.bundle.config', Cockpit, t)))

    ctx.slots.inject('plugins.detail.badge', () => ctx.slots.register({
      name: 'plugins.detail.badge',
      id: 'unthrottle-state',
      order: 20,
      locale: NS
    }, guarded('plugins.detail.badge', TitleBadges, t)))

    ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({
      name: 'plugins.detail.actions',
      id: 'unthrottle-actions',
      order: 20,
      locale: NS
    }, guarded('plugins.detail.actions', HeadActions, t)))

    // M3 probes: learn what DSH hands the conversation slots before drawing
    // anything there. They render nothing of their own (the label keeps the
    // shipped children) and report prop names once per mount.
    ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
      name: 'conversation.chat.turnTail',
      id: 'unthrottle-turn',
      order: 90,
      locale: NS
    }, guarded('conversation.chat.turnTail', TurnTag, t)))

    ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({
      name: 'conversation.input.model.label',
      locale: NS
    }, guarded('conversation.input.model.label', ModelLabel, t)))

    // DSH raises this notice when a turn ends with QUOTA; claim it only while
    // an Unthrottle route is selected, so other providers keep their own notice.
    // Know our own routes before the first failure, not only once a label polls.
    void pollServing()
    // One notice, one seat: the frame's shell slot while DSH declares it, the
    // session panel section once that is the only seat left. Both seats together
    // keep a single entry, and no seat at all degrades to no notice.
    const quotaSeats = { shell: false, panel: false }
    let panelSeat
    const setQuotaSeat = () => {
      if (quotaSeats.shell) {
        if (panelSeat) {
          panelSeat()
          panelSeat = undefined
        }
      } else if (quotaSeats.panel && !panelSeat) {
        panelSeat = ctx.slots.register({
          name: 'conversation.session.panel.section',
          id: 'unthrottle-quota',
          order: 90,
          locale: NS
        }, guarded('conversation.session.panel.section', (inner) => QuotaNotice({ ...inner, seat: 'panel' }), t))
      }
    }
    ctx.slots.inject('shell.quota-notice', () => {
      quotaSeats.shell = true
      const dispose = ctx.slots.register({
        name: 'shell.quota-notice',
        locale: NS,
        select: (owner) => claimsQuota(owner, selection.provider)
      }, guarded('shell.quota-notice', QuotaNotice, t))
      setQuotaSeat()
      return () => {
        quotaSeats.shell = false
        dispose()
        setQuotaSeat()
      }
    })
    ctx.slots.inject('conversation.session.panel.section', () => {
      quotaSeats.panel = true
      setQuotaSeat()
      return () => {
        quotaSeats.panel = false
        if (panelSeat) {
          panelSeat()
          panelSeat = undefined
        }
      }
    })
  }
}
