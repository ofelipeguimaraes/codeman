/** @fileoverview Header plan-usage chip provider rows (Claude above Codex). */

import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

function loadCodemanAppClass() {
  const constants = readFileSync(resolve(import.meta.dirname, '../src/web/public/constants.js'), 'utf8');
  const source = readFileSync(resolve(import.meta.dirname, '../src/web/public/app.js'), 'utf8');
  const chip = { innerHTML: '', title: '' };
  const mobile = { innerHTML: '', parentElement: { dataset: { usageMode: '' } } };
  const elements = new Map<string, object>([
    ['planUsageChip', chip],
    ['mobilePlanUsageRows', mobile],
  ]);
  const resets: { dataset: { resetAt: string }; textContent: string; title: string; closest: () => boolean }[] = [];
  const context = vm.createContext({
    console,
    Date,
    performance,
    setInterval: vi.fn(),
    clearInterval: vi.fn(),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: vi.fn(),
    HTMLCanvasElement: class HTMLCanvasElement {},
    fetch: (...args: Parameters<typeof fetch>) => global.fetch(...args),
    document: {
      addEventListener: vi.fn(),
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelectorAll: () => resets,
    },
    localStorage: {
      length: 0,
      key: vi.fn(),
      getItem: vi.fn(),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    },
    window: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
    MobileDetection: {},
  });
  vm.runInContext(`${constants}\n${source}\nglobalThis.__CodemanApp = CodemanApp;`, context);
  return {
    CodemanApp: (context as { __CodemanApp: new () => unknown }).__CodemanApp,
    chip,
    mobile,
    resets,
  };
}

type UsageApp = { updatePlanUsageChip: (data: unknown) => void };

describe('header plan usage chip', () => {
  it('refreshes the countdown and expires it without a new telemetry snapshot', () => {
    vi.useFakeTimers();
    try {
      const { CodemanApp, resets } = loadCodemanAppClass();
      const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;
      const resetAt = Date.now() + 127_000;
      const header = { dataset: { resetAt: String(resetAt) }, textContent: '', title: '', closest: () => false };
      const panel = { ...header, closest: () => true };
      resets.push(header, panel);

      app.updatePlanUsageChip({ sevenDay: { usedPercentage: 30, resetAt } });
      expect(header.textContent).toBe('↻ 2m');
      expect(panel.textContent).toBe('Resets in 2m');
      expect(panel.title).toContain(new Date(resetAt).toLocaleString());

      vi.advanceTimersByTime(15_000);
      expect(panel.textContent).toBe('Resets in 1m');
      vi.advanceTimersByTime(60_000);
      expect(panel.textContent).toBe('Resets in <1m');
      vi.advanceTimersByTime(60_000);
      expect(panel.textContent).toBe('Reset time passed');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows Antigravity quota groups in the header and in the phone popover', () => {
    const { CodemanApp, chip, mobile } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp & {
      loadAppSettingsFromStorage: () => object;
    };
    app.loadAppSettingsFromStorage = () => ({ planUsageMode: 'remaining' });
    app.updatePlanUsageChip({
      antigravity: {
        gemini: { fiveHour: { usedPercentage: 20, resetAt: 1000 } },
        thirdParty: { sevenDay: { usedPercentage: 75, resetAt: 2000 } },
      },
    });

    expect(chip.innerHTML).toContain('>Antigravity</span>');
    expect(chip.innerHTML).toContain('>AG Claude/GPT</span>');
    expect(chip.title).toContain('Antigravity · Gemini plan usage\n5-hour limit: 80% left');
    expect(chip.title).toContain('Antigravity · Claude/GPT plan usage\nWeekly limit: 25% left');
    expect(mobile.innerHTML).toContain('>Antigravity · Gemini</span>');
    expect(mobile.innerHTML).toContain('>Antigravity · Claude/GPT</span>');
    expect(mobile.parentElement.dataset.usageMode).toBe('left');

    app.updatePlanUsageChip({ antigravity: null });
    expect(chip.innerHTML).toBe('—');
    expect(mobile.innerHTML).toBe('');
  });

  it('shows what is left when planUsageMode is remaining, keeping the color by what is used', () => {
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp & {
      loadAppSettingsFromStorage: () => object;
    };
    app.loadAppSettingsFromStorage = () => ({ planUsageMode: 'remaining' });

    app.updatePlanUsageChip({
      fiveHour: { usedPercentage: 90, resetAt: 1000 },
      sevenDay: { usedPercentage: 30, resetAt: 2000 },
    });

    expect(chip.innerHTML).toContain('<span class="pu-val pu-red">10%</span>');
    expect(chip.innerHTML).toContain('<span class="pu-val pu-green">70%</span>');
    expect(chip.title).toContain('5-hour limit: 10% left');
    expect(chip.title).toContain('Weekly limit: 70% left');

    app.loadAppSettingsFromStorage = () => ({});
    app.updatePlanUsageChip({ fiveHour: { usedPercentage: 90, resetAt: 1000 } });
    expect(chip.innerHTML).toContain('<span class="pu-val pu-red">90%</span>');
    expect(chip.title).toContain('5-hour limit: 90% used');
  });

  it('renders Claude first and the main Codex limits underneath', () => {
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({
      fiveHour: { usedPercentage: 97, resetAt: 1000 },
      sevenDay: { usedPercentage: 44, resetAt: 2000 },
      codex: { sevenDay: { usedPercentage: 40, resetAt: 3000 } },
    });

    expect(chip.innerHTML).toContain('class="pu-row"');
    expect(chip.innerHTML).toContain('class="pu-provider">Claude</span>');
    expect(chip.innerHTML).toContain('class="pu-provider">Codex</span>');
    expect(chip.innerHTML.indexOf('Claude')).toBeLessThan(chip.innerHTML.indexOf('Codex'));
    expect(chip.innerHTML).toContain('97%');
    expect(chip.innerHTML).toContain('44%');
    expect(chip.innerHTML).toContain('40%');
    expect(chip.title).toContain('Claude plan usage');
    expect(chip.title).toContain('Codex plan usage');
  });

  it('shows plan names in the chip and popover, including when only one provider has limits', () => {
    const { CodemanApp, chip, mobile } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;
    const quota = { sevenDay: { usedPercentage: 40, resetAt: 3000 } };

    app.updatePlanUsageChip({
      ...quota,
      planName: 'Max 5x',
      codex: { ...quota, planName: 'Pro 100' },
      copilot: { monthly: quota.sevenDay, planName: 'Ignored' },
    });

    for (const { innerHTML } of [chip, mobile]) {
      expect(innerHTML).toContain('>Claude<span class="pu-plan" data-i18n-skip> (Max 5x)</span>');
      expect(innerHTML).toContain('>Codex<span class="pu-plan" data-i18n-skip> (Pro 100)</span>');
      expect(innerHTML).not.toContain('Ignored');
    }
    expect(chip.title).toContain('Claude (Max 5x) plan usage');
    expect(chip.title).toContain('Codex (Pro 100) plan usage');

    app.updatePlanUsageChip({ codex: { ...quota, planName: '<unsafe>' } });
    expect(chip.innerHTML).toContain('>Codex<span class="pu-plan" data-i18n-skip> (&lt;unsafe&gt;)</span>');
  });

  it('shows the Claude plan when quota windows are temporarily unavailable', () => {
    const { CodemanApp, chip, mobile } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({ planName: 'Max 5x' });

    for (const { innerHTML } of [chip, mobile]) {
      expect(innerHTML).toContain('>Claude<span class="pu-plan" data-i18n-skip> (Max 5x)</span>');
      expect(innerHTML).not.toContain('pu-win');
    }
    expect(chip.title).toBe('Claude (Max 5x) plan usage');
  });

  it('shows Fable alongside Claude limits with the same display mode and its own reset', () => {
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp & {
      loadAppSettingsFromStorage: () => object;
    };
    app.loadAppSettingsFromStorage = () => ({ planUsageMode: 'remaining' });
    const fableWeekly = { usedPercentage: 85, resetAt: Date.parse('2026-12-06T17:00:00Z') };
    const general = {
      fiveHour: { usedPercentage: 10, resetAt: 1000 },
      sevenDay: { usedPercentage: 20, resetAt: 2000 },
    };
    const codex = { sevenDay: { usedPercentage: 40, resetAt: 3000 } };

    app.updatePlanUsageChip({ ...general, fableWeekly, codex });

    const claudeRow = chip.innerHTML.slice(0, chip.innerHTML.indexOf('Codex'));
    expect(claudeRow).toContain('>Fable</span><span class="pu-val pu-red">15%</span>');
    expect(chip.title).toContain(
      `Fable weekly limit: 15% left (resets ${new Date(fableWeekly.resetAt).toLocaleString()})`
    );

    app.updatePlanUsageChip({ ...general, codex });
    expect(chip.innerHTML).not.toContain('Fable');
    expect(chip.title).not.toContain('Fable');
  });

  it('omits unavailable Codex windows instead of inventing zero usage', () => {
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({
      fiveHour: { usedPercentage: 10, resetAt: 1000 },
      sevenDay: { usedPercentage: 20, resetAt: 2000 },
      codex: { sevenDay: { usedPercentage: 40, resetAt: 3000 } },
    });

    const codexRow = chip.innerHTML.slice(chip.innerHTML.indexOf('Codex'));
    expect(codexRow).not.toContain('5h');
    expect(codexRow).toContain('7d');
  });

  it("keeps Claude's 5h slot as a dash when no session window is open", () => {
    // Claude Code ships `five_hour` "only while the API reports it and its
    // resets_at has not passed", so between session windows the key is simply
    // absent. The chip used to shrink to a lone 7d segment, which reads as a
    // broken feature rather than an idle window (reported 2026-09-01).
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({ sevenDay: { usedPercentage: 52, resetAt: 2000 } });

    expect(chip.innerHTML).toContain('pu-win-idle');
    expect(chip.innerHTML).toContain('5h');
    expect(chip.innerHTML).toContain('52%');
    expect(chip.title).toContain('no active session window');
  });

  it('renders no row at all for a provider reporting nothing', () => {
    // The placeholder must never stand alone: a row of em dashes would claim a
    // provider is idle when it is really absent.
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({ codex: { sevenDay: { usedPercentage: 40, resetAt: 3000 } } });

    expect(chip.innerHTML).not.toContain('pu-win-idle');
    expect(chip.innerHTML).toContain('40%');
  });

  it('drops the provider label when Claude is the only provider with limits', () => {
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({
      fiveHour: { usedPercentage: 60, resetAt: 1000 },
      sevenDay: { usedPercentage: 23, resetAt: 2000 },
    });

    expect(chip.innerHTML).toContain('class="pu-row"');
    expect(chip.innerHTML).not.toContain('pu-provider');
    expect(chip.innerHTML).not.toContain('Claude');
    expect(chip.innerHTML).toContain('60%');
    expect(chip.innerHTML).toContain('23%');
    // The tooltip still names the provider — it has room, and the chip no longer does.
    expect(chip.title).toContain('Claude plan usage');
  });

  it('drops the provider label when Codex is the only provider with limits', () => {
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({
      codex: { fiveHour: { usedPercentage: 12, resetAt: 3000 } },
    });

    expect(chip.innerHTML).toContain('class="pu-row"');
    expect(chip.innerHTML).not.toContain('pu-provider');
    expect(chip.innerHTML).toContain('12%');
    expect(chip.title).toContain('Codex plan usage');
  });

  it('shows Copilot as a monthly window with request counts in the tooltip', () => {
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({
      fiveHour: { usedPercentage: 10, resetAt: 1000 },
      sevenDay: { usedPercentage: 20, resetAt: 2000 },
      copilot: { monthly: { usedPercentage: 24.3, resetAt: 3000, used: 1215, limit: 5000 } },
    });

    expect(chip.innerHTML).toContain('class="pu-provider">Copilot</span>');
    expect(chip.innerHTML).toContain('mo');
    expect(chip.innerHTML).toContain('24%');
    expect(chip.title).toContain('Copilot plan usage');
    expect(chip.title).toContain('1215 of 5000 requests');
    // Only Copilot's own row carries a monthly window.
    const claudeRow = chip.innerHTML.slice(0, chip.innerHTML.indexOf('Copilot'));
    expect(claudeRow).not.toContain('>mo<');
  });

  it('shows one Antigravity row per model group, with the group in the tooltip', () => {
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({
      fiveHour: { usedPercentage: 10, resetAt: 1000 },
      sevenDay: { usedPercentage: 20, resetAt: 2000 },
      antigravity: {
        gemini: {
          fiveHour: { usedPercentage: 36.4, resetAt: 3000 },
          sevenDay: { usedPercentage: 87.7, resetAt: 4000 },
        },
        thirdParty: { fiveHour: { usedPercentage: 0, resetAt: 0 }, sevenDay: { usedPercentage: 55.2, resetAt: 5000 } },
      },
    });

    expect(chip.innerHTML).toContain('data-short="AG" class="pu-provider">Antigravity</span>');
    expect(chip.innerHTML).toContain('data-short="AG-C" class="pu-provider">AG Claude/GPT</span>');
    expect(chip.innerHTML.indexOf('Claude</span>')).toBeLessThan(chip.innerHTML.indexOf('Antigravity</span>'));
    expect(chip.innerHTML.indexOf('Antigravity</span>')).toBeLessThan(chip.innerHTML.indexOf('AG Claude/GPT'));
    expect(chip.innerHTML).toContain('36%');
    expect(chip.innerHTML).toContain('88%');
    expect(chip.innerHTML).toContain('55%');
    expect(chip.title).toContain('Antigravity · Gemini plan usage');
    expect(chip.title).toContain('Antigravity · Claude/GPT plan usage');
  });

  it('identifies a lone Antigravity group without adding a placeholder window', () => {
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({ antigravity: { gemini: { sevenDay: { usedPercentage: 42, resetAt: 3000 } } } });
    expect(chip.innerHTML).toContain('42%');
    expect(chip.innerHTML).toContain('data-short="AG" class="pu-provider">Antigravity</span>');
    expect(chip.innerHTML).not.toContain('pu-win-idle');

    app.updatePlanUsageChip({ antigravity: null });
    expect(chip.innerHTML).toBe('—');
  });

  it('shows a lone Copilot row without a provider label or a Claude placeholder', () => {
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({ copilot: { monthly: { usedPercentage: 80, resetAt: 3000 } } });

    expect(chip.innerHTML).toContain('80%');
    expect(chip.innerHTML).not.toContain('pu-provider');
    expect(chip.innerHTML).not.toContain('pu-win-idle');
  });

  it('renders no Copilot row when the provider reports nothing', () => {
    const { CodemanApp, chip } = loadCodemanAppClass();
    const app = Object.create((CodemanApp as { prototype: object }).prototype) as UsageApp;

    app.updatePlanUsageChip({ sevenDay: { usedPercentage: 30, resetAt: 2000 }, copilot: null });

    expect(chip.innerHTML).not.toContain('Copilot');
  });
});
