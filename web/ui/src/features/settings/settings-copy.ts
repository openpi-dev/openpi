import { useTranslation } from "react-i18next";
import type { WebSettingsPluginSummary } from "../../../../protocol/types.ts";

export function useSettingsCopy() {
  const { i18n } = useTranslation();
  const lang = (i18n.resolvedLanguage ?? i18n.language ?? "en").toLowerCase();
  const zh = lang.startsWith("zh");
  return {
    zh,
    generalNav: zh ? "通用设置" : "General",
    preferencesGroup: zh ? "常规" : "Preferences",
    chatExperienceGroup: zh ? "会话偏好" : "Chat experience",
    interactionAndShortcutsGroup: zh
      ? "交互与快捷键"
      : "Interaction & shortcuts",
    dataManagementGroup: zh ? "数据管理" : "Data management",
    versionAndSetupGroup: zh ? "版本与 OpenPI Setup" : "Version & OpenPI Setup",
    advancedAppearance: zh ? "高级外观" : "Advanced appearance",
    chatWidthAutoLabel: zh ? "自动" : "Auto",
    fontSizeTitle: zh ? "字号大小" : "Font size",
    fontSizeDescription: zh
      ? "仅影响会话内容的字号"
      : "Only affects conversation content",
    fontSizeMore: zh ? "更多字体设置" : "More font settings",
    fontSizeIncrease: zh ? "增大字号" : "Increase font size",
    fontSizeDecrease: zh ? "减小字号" : "Decrease font size",
    textFontTitle: zh ? "正文字体" : "Text font",
    textFontDescription: zh
      ? "用于界面与会话正文"
      : "Used for the interface and conversation text",
    fontDefaultLabel: zh ? "默认" : "Default",
    codeFontTitle: zh ? "代码字体" : "Code font",
    codeFontDescription: zh
      ? "用于代码块、行内代码与工具输出"
      : "Used for code blocks, inline code, and tool output",
    codeFontSizeTitle: zh ? "代码字号" : "Code font size",
    terminalFontTitle: zh ? "终端字体" : "Terminal font",
    terminalFontDescription: zh
      ? "用于工作台终端"
      : "Used for the workbar terminal",
    terminalFontSizeTitle: zh ? "终端字号" : "Terminal font size",
    fontPresetDefault: zh ? "默认等宽" : "Default monospace",
    fontPresetSystemMono: zh ? "系统等宽" : "System monospace",
    shortcutsSummaryTitle: zh ? "键盘快捷键" : "Keyboard shortcuts",
    shortcutsSummaryDesc: zh
      ? "当前工作区与输入框已启用的原生快捷键"
      : "Built-in shortcuts active in the composer and sidebar",
    shortcutSendLabel: zh ? "发送" : "Send",
    shortcutNewlineLabel: zh ? "换行" : "New line",
    shortcutNewSessionLabel: zh ? "新建会话" : "New session",
    shortcutSearchLabel: zh ? "全文搜索" : "Search",
    executionConfigHeading: zh ? "执行配置" : "Execution",
    pluginManageAll: zh ? "管理全部" : "Manage all",
    archivedChatsDescription: zh
      ? "浏览、搜索并恢复已归档的历史会话"
      : "Browse, search, and restore archived sessions",
    manageArchived: zh ? "管理" : "Manage",
    collapse: zh ? "收起" : "Collapse",
    versionAndRuntimeInfo: zh ? "版本与运行信息" : "Version & runtime info",
    versionAndRuntimeHint: zh
      ? "查看前端构建版本、后端诊断与源码修订"
      : "Inspect frontend build, backend diagnostics, and revision",
    expand: zh ? "展开" : "Expand",
    defaultModelLabel: zh ? "新会话默认模型" : "Default model for new sessions",
    changeDefaultModel: zh ? "更改" : "Change",
    pluginOverview: zh ? "全部" : "Overview",
    pluginTabPlugins: zh ? "Pi 插件" : "Pi Plugins",
    pluginTabSkills: zh ? "技能" : "Skills",
    pluginTabSubagents: zh ? "子代理" : "Subagents",
    pluginTabWebSearch: zh ? "联网搜索" : "Web Search",
    pluginTabBrowser: zh ? "浏览器" : "Browser",
    pluginTabConfig: zh ? "高级配置" : "Configuration",
    pluginBackToOverview: zh ? "返回插件概览" : "Back to plugins",
    pluginBackToList: zh ? "返回插件列表" : "Back to plugin list",
    pluginUnavailableTitle: zh ? "插件不可用" : "Plugin unavailable",
    pluginUnavailableDescription: zh
      ? "未找到所选插件包，可能已被移除、禁用或尚未加载。"
      : "The selected plugin package is unavailable. It may have been removed or unloaded.",
    pluginPageTitle: zh ? "插件" : "Plugins",
    pluginPageIntro: zh
      ? "安装、启用和配置插件"
      : "Install, enable, and configure plugins",
    pluginHelpLabel: zh ? "插件说明" : "About plugins",
    pluginAddMenu: zh ? "选择添加的资源" : "Choose a resource to add",
    refreshLabel: zh ? "刷新" : "Refresh",
    pluginPageHelp: zh
      ? "管理 Pi 插件、技能资源、子代理上限、联网搜索、浏览器权限与执行配置"
      : "Manage Pi plugins, skills, subagent limits, web search, browser control, and advanced configuration",
    pluginCapabilitiesHeading: zh ? "内置扩展能力" : "Capabilities",
    pluginPackagesHeading: zh ? "已发现的 Pi 插件包" : "Discovered Pi packages",
    pluginNoPackagesHint: zh
      ? "当前工作区或用户目录未安装外部 Pi 插件包，可随时安装。"
      : "No external Pi plugin packages installed yet.",
    pluginManageAction: zh ? "配置" : "Configure",
    pluginReturnToChat: zh ? "返回会话" : "Back to chat",
    subagentsSummary: (concurrency: number, maxCalls: number) =>
      zh
        ? `并发上限 ${concurrency} · 总调用 ${maxCalls}`
        : `Concurrency ${concurrency} · Max calls ${maxCalls}`,
    skillsSummary: (count: number) =>
      zh
        ? `${count} 个可用技能`
        : `${count} ${count === 1 ? "skill" : "skills"}`,
    pluginsSummary: (count: number) =>
      zh
        ? `${count} 个插件包`
        : `${count} ${count === 1 ? "package" : "packages"}`,
    pluginResourceSummary: (plugin: WebSettingsPluginSummary) => {
      const { extensions, skills, prompts, themes } = plugin;
      const count = (amount: number, unit: string) =>
        `${amount} ${unit}${amount === 1 ? "" : "s"}`;
      return zh
        ? `${extensions.length} 扩展 · ${skills.length} 技能 · ${prompts.length} 提示词 · ${themes.length} 主题`
        : `${extensions.length} ext · ${count(skills.length, "skill")} · ${count(prompts.length, "prompt")} · ${count(themes.length, "theme")}`;
    },
    browserSummary: zh ? "浏览器扩展与权限" : "Browser extension & permissions",
    configSummary: zh
      ? "编辑后命令、响应详细度、推理摘要与思考层级"
      : "Post-edit command, response verbosity, summaries & thinking levels",
  };
}
