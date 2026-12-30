/** @fileoverview Server-backed browser preferences, scoped to the signed-in owner. */
import { z } from 'zod';
import { ownerLayoutKey } from '../tab-layout-persistence.js';
import { SettingsUpdateSchema } from './schemas.js';

const fontWeight = z.string().regex(/^(?:[1-9]\d{0,2}|1000|normal|bold)?$/);
const browserSettings = z
  .strictObject({
    showFontControls: z.boolean(),
    showSystemStats: z.boolean(),
    showGpuStats: z.boolean(),
    showCpuMhz: z.boolean(),
    showTokenCount: z.boolean(),
    showCost: z.boolean(),
    showLifecycleLog: z.boolean(),
    showResponseViewer: z.boolean(),
    showRedrawButton: z.boolean(),
    showMonitor: z.boolean(),
    showProjectInsights: z.boolean(),
    showFileBrowser: z.boolean(),
    showSubagents: z.boolean(),
    subagentActiveTabOnly: z.boolean(),
    tabTwoRows: z.boolean(),
    showTabCliLogos: z.boolean(),
    localEchoEnabled: z.boolean(),
    keyboardHoldsRows: z.boolean(),
    cjkInputEnabled: z.boolean(),
    cjkInputHoldUntilEnter: z.boolean(),
    extendedKeyboardBar: z.boolean(),
    showPlanUsageLimits: z.boolean(),
    showAttachmentsButton: z.boolean(),
    showFileViewerButton: z.boolean(),
    webglRendererEnabled: z.boolean(),
    terminalWheelLocalScrollback: z.boolean(),
    historyReloadAction: z.boolean(),
    autoCopySelection: z.boolean(),
    copyStripMargin: z.boolean(),
    showSessionButton: z.boolean(),
    showAwayDigestButton: z.boolean(),
    codexFilePreviewsEnabled: z.boolean(),
    showCronButton: z.boolean(),
    showGitStatus: z.boolean(),
    gitStatusTree: z.boolean(),
    showEditHistory: z.boolean(),
    chatViewDefault: z.boolean(),
    showChatViewSwitch: z.boolean(),
    showTabDetachButton: z.boolean(),
    showTabNewButton: z.boolean(),
    mobileOverviewEnabled: z.boolean(),
    sessionLineageLines: z.boolean(),
    showSplitButton: z.boolean(),
    showLocalModelButton: z.boolean(),
    showWelcomeSlogan: z.boolean(),
    homeSessionView: z.enum(['sessions', 'groups']),
    conversationAgentCards: z.boolean(),
    showInstanceCount: z.boolean(),
    showRunMenuHistory: z.boolean(),
    showRunMenuWeb: z.boolean(),
    runMenuAgents: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)).max(64),
    showVersion: z.boolean(),
    showCaseGit: z.boolean(),
    showTileGridButton: z.boolean(),
    tileDetachEnabled: z.boolean(),
    headerBrand: z.enum(['hidden', 'name', 'favicon']),
    language: z.enum(['en', 'zh-CN', 'pt-BR']),
    skin: z.enum([
      'og',
      'daylight-green',
      'daylight-blue',
      'paper-gray',
      'solarized-light',
      'catppuccin-latte',
      'rose-pine-dawn',
      'chatgpt-like',
      'claude-like',
      'gemini-like',
      'chatgpt-like-light',
      'chatgpt-like-dark',
      'claude-like-light',
      'claude-like-dark',
      'gemini-like-light',
      'gemini-like-dark',
    ]),
    terminalFontFamily: z.string().max(200),
    terminalAppearance: z.enum(['follow-skin', 'light', 'dark']),
    terminalFontWeight: fontWeight,
    terminalFontWeightBold: fontWeight,
    gitStatusMaxRepos: z.number().int().min(1).max(50),
    gitStatusTimeoutSeconds: z.number().int().min(5).max(120),
    casePickerLabel: z.enum(['name', 'path']),
    conversationAgentNames: z.string().max(60),
    headerStatsStyle: SettingsUpdateSchema.shape.headerStatsStyle,
    planUsageMode: SettingsUpdateSchema.shape.planUsageMode,
    desktopPlanUsageLayout: z.enum(['current', 'inline', 'popover', 'hidden']),
    desktopPlanUsageProviders: z
      .array(z.enum(['claude', 'codex', 'copilot', 'antigravityGemini', 'antigravityThirdParty']))
      .max(5),
    tabOrientation: SettingsUpdateSchema.shape.tabOrientation,
    tabRailWidth: SettingsUpdateSchema.shape.tabRailWidth,
    tabRailDetail: SettingsUpdateSchema.shape.tabRailDetail,
    tabRailSort: SettingsUpdateSchema.shape.tabRailSort,
    tabArrangement: SettingsUpdateSchema.shape.tabArrangement,
    tabStateOrder: SettingsUpdateSchema.shape.tabStateOrder,
    sessionListLayout: SettingsUpdateSchema.shape.sessionListLayout,
    sessionSidebarFontSize: SettingsUpdateSchema.shape.sessionSidebarFontSize,
    shortcutOverrides: z.record(
      z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,59}$/),
      z.strictObject({
        binding: z.string().max(80).optional(),
        disabled: z.boolean().optional(),
      })
    ),
  })
  .partial();

const voiceSettings = SettingsUpdateSchema.shape.voiceSettings.unwrap().omit({ apiKey: true }).strict();
const preferences = z
  .strictObject({
    settings: browserSettings,
    activeSessionId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,80}$/)
      .nullable(),
    terminalFontSize: z.number().int().min(10).max(24),
    notificationPreferences: SettingsUpdateSchema.shape.notificationPreferences,
    voiceSettings,
    readAloudSettings: SettingsUpdateSchema.shape.readAloudSettings,
    animations: z
      .strictObject({
        tab: z.string().max(40),
        win: z.string().max(40),
        line: z.string().max(40),
        term: z.string().max(40),
        tile: z.string().max(40),
        tileOrder: z.string().max(40),
        termSwitch: z.enum(['0', '1']),
        switchLoader: z.enum(['robot', 'buddy', 'eyes', 'classic', 'code']),
        stagger: z.string().max(10),
        speed: z.string().max(10),
      })
      .partial(),
  })
  .partial();

export const UserPreferencesPatchSchema = preferences.extend({ seed: z.boolean().optional() });
type UserPreferences = z.infer<typeof preferences>;

function savedOwners(settings: Record<string, unknown>): Record<string, unknown> {
  const owners = settings.userPreferences;
  return owners && typeof owners === 'object' && !Array.isArray(owners) ? (owners as Record<string, unknown>) : {};
}

export function readUserPreferences(settings: Record<string, unknown>, owner?: string): UserPreferences {
  const owners = savedOwners(settings);
  const key = ownerLayoutKey(owner);
  if (!Object.hasOwn(owners, key)) return {};
  // Strip keys left behind by a newer binary after a rollback. Nested schemas still
  // validate known fields and exclude credentials from the browser bootstrap.
  const parsed = preferences.strip().safeParse(owners[key]);
  return parsed.success ? parsed.data : {};
}

export function updateUserPreferences(
  settings: Record<string, unknown>,
  owner: string | undefined,
  { seed, ...patch }: z.infer<typeof UserPreferencesPatchSchema>
): Record<string, unknown> | undefined {
  const prior = readUserPreferences(settings, owner);
  const merge = <T extends object>(before: T | undefined, changes: T | undefined): T | undefined =>
    !changes ? before : seed ? { ...changes, ...before } : { ...before, ...changes };
  const next = {
    ...merge(prior, patch),
    settings: merge(prior.settings, patch.settings),
    animations: merge(prior.animations, patch.animations),
  };
  if (JSON.stringify(prior) === JSON.stringify(next)) return undefined;
  return {
    ...settings,
    userPreferences: { ...savedOwners(settings), [ownerLayoutKey(owner)]: next },
  };
}
