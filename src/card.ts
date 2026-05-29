export type RunCardState = {
  status: 'running' | 'done' | 'error' | 'stopped';
  cwd: string;
  promptPreview: string;
  tools: string[];
  color?: string;
  output?: string;
  error?: string;
};

export function runCard(state: RunCardState): object {
  const color = state.status === 'error' ? 'red' : state.color ?? 'blue';
  const title =
    state.status === 'running'
      ? 'Codex 正在处理'
      : state.status === 'done'
        ? 'Codex 已完成'
        : state.status === 'stopped'
          ? 'Codex 已停止'
          : 'Codex 运行失败';
  const lines = [
    `**状态**：${title}`,
    `**工作目录**：${escapeText(state.cwd)}`,
    `**请求**：${escapeText(state.promptPreview)}`,
  ];
  if (state.tools.length > 0) {
    lines.push(`**工具调用**：${state.tools.slice(-6).map(escapeText).join('，')}`);
  }
  if (state.error) lines.push(`**错误**：${escapeText(state.error)}`);
  if (state.output) lines.push('', trimForCard(state.output));

  return {
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    header: {
      template: color,
      title: {
        tag: 'plain_text',
        content: title,
      },
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: lines.join('\n'),
        },
      },
    ],
  };
}

function trimForCard(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 7000 ? `${trimmed.slice(0, 7000)}\n\n...` : trimmed;
}

function escapeText(value: string): string {
  return value.replace(/\*/g, '\\*').replace(/_/g, '\\_').slice(0, 400);
}
