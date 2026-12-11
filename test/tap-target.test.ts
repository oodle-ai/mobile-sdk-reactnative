import { describe, expect, it } from 'vitest';
import { collectText, componentName, masksTapText, resolveTapTarget, type FiberLike } from '../src/events/tap-target';

const opts = { actionNameAttribute: 'oodle-action-name', useAccessibilityLabel: true };

/** Builds a chain of fibers, outermost first, and links parents and children. */
function chain(...nodes: FiberLike[]): FiberLike[] {
  for (let i = 1; i < nodes.length; i++) {
    nodes[i].return = nodes[i - 1];
    nodes[i - 1].child = nodes[i];
  }
  return nodes;
}

function Header() {}
// React Native's shape: memo(forwardRef(fn)), with displayName on the memo.
const PressableInner = { $$typeof: 'forwardRef', render: function minified() {} };
const PressableMemo = { $$typeof: 'memo', type: PressableInner, displayName: 'Pressable' };
const noop = () => {};

/** The two fibers React makes for a memo(forwardRef) element. */
function pressable(props: Record<string, unknown>): FiberLike[] {
  return [
    { type: PressableMemo, memoizedProps: props },
    { type: PressableInner, memoizedProps: props },
  ];
}

describe('resolveTapTarget', () => {
  it('names a Pressable by its accessibility label', () => {
    const nodes = chain(
      { type: Header, memoizedProps: {} },
      ...pressable({ onPress: noop, accessibilityLabel: 'Notifications, 1 unread' }),
      { type: 'RCTView', memoizedProps: {} },
      { type: 'RCTView', memoizedProps: {} },
    );
    const host = nodes[nodes.length - 1];
    const t = resolveTapTarget(host, opts)!;
    expect(t.name).toBe('Pressable ("Notifications, 1 unread")');
    expect(t.component).toBe('Pressable');
    expect(t.path).toContain('Header');
  });

  // RN 0.88: Pressable renders the JS View with its role, and that View
  // is found first. The name is the component with the handler.
  it('names a Pressable by itself, not the View it renders', () => {
    const textLeaf: FiberLike = { tag: 6, memoizedProps: 'Customers & sites' };
    const nodes = chain(
      { type: function Row() {}, memoizedProps: { onPress: noop } },
      ...pressable({ onPress: noop }),
      { type: function View() {}, memoizedProps: { accessibilityRole: 'button', accessible: true } },
      { type: 'RCTView', memoizedProps: {} },
      { type: 'RCTText', memoizedProps: { children: 'Customers & sites' } },
      textLeaf,
    );
    const t = resolveTapTarget(nodes[nodes.length - 2], opts)!;
    expect(t.name).toBe('Pressable ("Customers & sites")');
    expect(t.component).toBe('Pressable');
  });

  it('uses the text inside the button when there is no label', () => {
    const textHost: FiberLike = { type: 'RCTText', memoizedProps: { children: 'Save' } };
    const textLeaf: FiberLike = { tag: 6, memoizedProps: 'Save draft' };
    const [, , view] = chain(
      { type: function TouchableOpacity() {}, memoizedProps: { onPress: noop } },
      { type: 'RCTView', memoizedProps: {} },
      textHost,
      textLeaf,
    );
    const t = resolveTapTarget(view, opts)!;
    expect(t.name).toBe('TouchableOpacity ("Save draft")');
  });

  it('prefers the action name attribute, even on a wrapper above', () => {
    const nodes = chain(
      { type: function Card() {}, memoizedProps: { 'oodle-action-name': 'Open order' } },
      ...pressable({ onPress: noop, accessibilityLabel: 'FW-1042' }),
      { type: 'RCTView', memoizedProps: {} },
    );
    const host = nodes[nodes.length - 1];
    expect(resolveTapTarget(host, opts)!.name).toBe('Open order');
  });

  it('skips the accessibility label when told to', () => {
    const nodes = chain(
      ...pressable({ onPress: noop, accessibilityLabel: 'secret' }),
      { type: 'RCTView', memoizedProps: {} },
    );
    const host = nodes[nodes.length - 1];
    expect(resolveTapTarget(host, { ...opts, useAccessibilityLabel: false })!.name).toBe('Pressable');
  });

  it('ignores taps on views that do not respond', () => {
    const [, host] = chain({ type: function Screen() {}, memoizedProps: {} }, { type: 'RCTView', memoizedProps: {} });
    expect(resolveTapTarget(host, opts)).toBeNull();
    expect(resolveTapTarget(null, opts)).toBeNull();
  });

  it('survives cycles and odd props', () => {
    const a: FiberLike = { type: 'RCTView', memoizedProps: null };
    a.return = a;
    expect(resolveTapTarget(a, opts)).toBeNull();
  });
});

describe('helpers', () => {
  it('reads component names from memo and forwardRef wrappers', () => {
    expect(componentName({ type: { render: function Inner() {} } })).toBe('Inner');
    expect(componentName({ displayName: 'Shown' })).toBe('Shown');
    expect(componentName(undefined)).toBe('');
  });

  it('limits collected text', () => {
    const root: FiberLike = {};
    let prev: FiberLike = root;
    for (let i = 0; i < 100; i++) {
      const leaf: FiberLike = { memoizedProps: 'word' + i };
      if (prev === root) root.child = leaf;
      else prev.sibling = leaf;
      prev = leaf;
    }
    expect(collectText(root).length).toBeLessThanOrEqual(100);
  });
});

describe('resolveTapTarget privacy', () => {
  function rowIn(wrapperId: string | null, rowProps: Record<string, unknown> = { onPress: noop }) {
    const textLeaf: FiberLike = { tag: 6, memoizedProps: 'John Smith, balance $4,210' };
    const nodes = chain(
      { type: 'RCTView', memoizedProps: wrapperId ? { nativeID: wrapperId } : {} },
      { type: function Screen() {}, memoizedProps: {} },
      ...pressable(rowProps),
      { type: 'RCTView', memoizedProps: {} },
      { type: 'RCTText', memoizedProps: {} },
      textLeaf,
    );
    return nodes[nodes.length - 2];
  }

  it('sends no text from a tap inside a hidden or masked OodlePrivacy view', () => {
    for (const level of ['hidden', 'mask']) {
      const t = resolveTapTarget(rowIn(`oodle-privacy-${level}`), opts)!;
      expect(t.name).toBe('Pressable');
      expect(t.label).toBe('');
      expect(t.private).toBe(true);
    }
  });

  it('sends no accessibility label inside a masked view', () => {
    const t = resolveTapTarget(
      rowIn('oodle-privacy-mask', { onPress: noop, accessibilityLabel: 'Pay John Smith' }),
      opts,
    )!;
    expect(t.label).toBe('');
  });

  it('keeps the action name attribute inside a masked view', () => {
    const t = resolveTapTarget(
      rowIn('oodle-privacy-hidden', { onPress: noop, 'oodle-action-name': 'Open account' }),
      opts,
    )!;
    expect(t.name).toBe('Open account');
    expect(t.private).toBe(true);
  });

  it('masks the label under mask-all, except inside an allow view', () => {
    const masked = resolveTapTarget(rowIn(null), { ...opts, maskText: true })!;
    expect(masked.label).toBe('');
    expect(masked.private).toBe(false);
    const allowed = resolveTapTarget(rowIn('oodle-privacy-allow'), { ...opts, maskText: true })!;
    expect(allowed.label).toBe('John Smith, balance $4,210');
  });

  function rowUnder(...outer: Array<{ type: string; memoizedProps: Record<string, unknown> }>) {
    const textLeaf: FiberLike = { tag: 6, memoizedProps: 'John Smith' };
    const nodes = chain(
      ...outer,
      ...pressable({ onPress: noop }),
      { type: 'RCTText', memoizedProps: {} },
      textLeaf,
    );
    return nodes[nodes.length - 2];
  }
  const view = (type: string, memoizedProps: Record<string, unknown> = {}) => ({ type, memoizedProps });
  const oodle = (level: string) => view('RCTView', { nativeID: `oodle-privacy-${level}` });

  it('masks a tap inside a view that another SDK hides or masks', () => {
    for (const marker of [
      view('RNSentryReplayMask'),
      view('DdPrivacyView', { hide: true }),
      view('DdPrivacyView', { textAndInputPrivacy: 'MASK_ALL' }),
    ]) {
      const t = resolveTapTarget(rowUnder(marker), opts)!;
      expect(t.label).toBe('');
      expect(t.private).toBe(true);
    }
  });

  it('sends no position, but the label, where another SDK hides touches', () => {
    const t = resolveTapTarget(rowUnder(view('DdPrivacyView', { touchPrivacy: 'HIDE' })), opts)!;
    expect(t.label).toBe('John Smith');
    expect(t.private).toBe(true);
  });

  it('shows nothing more for a view that another SDK shows', () => {
    const marker = view('DdPrivacyView', { textAndInputPrivacy: 'MASK_SENSITIVE_INPUTS' });
    expect(resolveTapTarget(rowUnder(marker), { ...opts, maskText: true })!.label).toBe('');
    expect(resolveTapTarget(rowUnder(view('RNSentryReplayUnmask')), { ...opts, maskText: true })!.label).toBe('');
  });

  it('lets an OodlePrivacy view show again what another SDK masks, but not what it hides', () => {
    const mask = view('RNSentryReplayMask');
    expect(resolveTapTarget(rowUnder(mask, oodle('allow')), opts)!.label).toBe('John Smith');
    expect(resolveTapTarget(rowUnder(oodle('allow'), mask), opts)!.label).toBe('');
    expect(resolveTapTarget(rowUnder(view('DdPrivacyView', { hide: true }), oodle('allow')), opts)!.label).toBe('');
  });

  it('names a tap by the name prop of another SDK, after its own', () => {
    const named = (extra: Record<string, unknown>) => {
      const nodes = chain(...pressable({ onPress: noop, ...extra }), { type: 'RCTText', memoizedProps: {} });
      return resolveTapTarget(nodes[nodes.length - 1], { ...opts, maskText: true })!.name;
    };
    expect(named({ 'sentry-label': 'Pay' })).toBe('Pay');
    expect(named({ 'dd-action-name': 'Pay invoice', 'sentry-label': 'Pay' })).toBe('Pay invoice');
    expect(named({ 'oodle-action-name': 'Settle', 'dd-action-name': 'Pay invoice' })).toBe('Settle');
  });

  it('makes no tap of a view that only another SDK names', () => {
    const nodes = chain({ type: 'RCTView', memoizedProps: { 'sentry-label': 'Card' } });
    expect(resolveTapTarget(nodes[nodes.length - 1], opts)).toBeNull();
  });

  it('masks tap text only when the replay is on and masks all text', () => {
    // The default privacy is mask-all also when replay is off. Then there
    // is no replay to match, and the taps of the comparison runs with
    // replay off had no labels.
    expect(masksTapText({ enabled: false, textAndInputPrivacy: 'mask-all' })).toBe(false);
    expect(masksTapText({ enabled: true, textAndInputPrivacy: 'mask-all' })).toBe(true);
    expect(masksTapText({ enabled: true, textAndInputPrivacy: 'mask-all-inputs' })).toBe(false);
  });

  it('uses the text of the button when nothing masks it', () => {
    const t = resolveTapTarget(rowIn(null), opts)!;
    expect(t.label).toBe('John Smith, balance $4,210');
    expect(t.private).toBe(false);
  });
});
