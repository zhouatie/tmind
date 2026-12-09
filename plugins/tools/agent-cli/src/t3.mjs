export function pickNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return '';
}

export function parseT3Json(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return undefined;

  const tryParse = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };

  const direct = tryParse(trimmed);
  if (direct !== undefined) return direct;

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.startsWith('{') || line.startsWith('[')) {
      const parsed = tryParse(line);
      if (parsed !== undefined) return parsed;
    }
  }

  if (trimmed.endsWith('}')) {
    let idx = trimmed.lastIndexOf('\n{');
    while (idx >= 0) {
      const parsed = tryParse(trimmed.slice(idx + 1));
      if (parsed !== undefined) return parsed;
      idx = trimmed.lastIndexOf('\n{', idx - 1);
    }
  }

  return undefined;
}

export function extractThreadMetadata(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {};
  }
  const thread =
    data.thread && typeof data.thread === 'object' ? data.thread : undefined;

  const threadId = pickNonEmptyString(data.threadId, data.id, thread?.threadId, thread?.id);
  const threadLink = pickNonEmptyString(data.link, thread?.link);
  const threadTitle = pickNonEmptyString(data.title, thread?.title);
  const worktreePath = pickNonEmptyString(data.worktreePath, thread?.worktreePath);
  const providerInstanceId = pickNonEmptyString(
    data.providerInstanceId,
    thread?.providerInstanceId
  );
  const model = pickNonEmptyString(data.model, thread?.model);

  const metadata = {};
  if (threadId) metadata.t3ThreadId = threadId;
  if (threadLink) metadata.t3ThreadLink = threadLink;
  if (threadTitle) metadata.t3ThreadTitle = threadTitle;
  if (worktreePath) metadata.t3WorktreePath = worktreePath;
  if (providerInstanceId) metadata.providerInstanceId = providerInstanceId;
  if (model) metadata.model = model;
  return metadata;
}

function formatQuestionItem(item) {
  if (!item) return '';
  if (typeof item === 'string') return item.trim();
  if (typeof item !== 'object') return '';

  const text = pickNonEmptyString(item.question, item.prompt, item.title, item.text, item.message);
  const options = Array.isArray(item.options) ? item.options : [];
  const lines = [];
  if (text) lines.push(text);
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i];
    const label =
      typeof opt === 'string'
        ? opt.trim()
        : pickNonEmptyString(opt?.label, opt?.title, opt?.value);
    if (label) {
      lines.push(`  ${i + 1}. ${label}`);
    }
  }
  return lines.join('\n');
}

export function extractReplyText(data) {
  if (!data || typeof data !== 'object') {
    return '';
  }

  const direct = pickNonEmptyString(
    data.reply,
    data.text,
    data.message,
    data.response,
    data.result,
    data.answer
  );
  if (direct) {
    return direct;
  }

  if (data.output !== undefined && data.output !== null) {
    if (typeof data.output === 'string' && data.output.trim()) {
      return data.output.trim();
    }
    if (typeof data.output === 'object') {
      const nested = pickNonEmptyString(
        data.output.commitMessage,
        data.output.message,
        data.output.subject,
        data.output.text
      );
      if (nested) return nested;
      return JSON.stringify(data.output, null, 2);
    }
  }

  if (Array.isArray(data.messages)) {
    for (let i = data.messages.length - 1; i >= 0; i -= 1) {
      const msg = data.messages[i];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role === 'assistant') {
        const text = pickNonEmptyString(msg.text, msg.content, msg.message);
        if (text) return text;
      }
    }
  }

  const questionChunks = [];
  if (Array.isArray(data.questions)) {
    for (const q of data.questions) {
      const formatted = formatQuestionItem(q);
      if (formatted) questionChunks.push(formatted);
    }
  } else if (data.pendingQuestion || data.question || data.prompt || data.request) {
    const formatted = formatQuestionItem(
      data.pendingQuestion || data.question || data.prompt || data.request
    );
    if (formatted) questionChunks.push(formatted);
  }
  if (questionChunks.length > 0) {
    return questionChunks.join('\n\n');
  }

  const errText = pickNonEmptyString(
    typeof data.error === 'string' ? data.error : '',
    data.error && typeof data.error === 'object' ? data.error.message : ''
  );
  if (errText) {
    return errText;
  }

  return '';
}

export function extractErrorText(data, fallbackStderr = '') {
  if (data && typeof data === 'object') {
    const fromData = pickNonEmptyString(
      typeof data.error === 'string' ? data.error : '',
      data.error && typeof data.error === 'object' ? data.error.message : ''
    );
    if (fromData) return fromData;
  }
  return typeof fallbackStderr === 'string' ? fallbackStderr.trim() : '';
}
