import { timingSafeEqual } from 'node:crypto';

const OWNER = 'BtnDmtsTR';
const REPO = 'CodeFusion-AI';
const BASE_BRANCH = 'main';
const MAX_TOOL_CALLS = 12;
const MAX_FILE_BYTES = 350_000;
const ALLOWED_PREFIXES = ['src/'];
const ALLOWED_EXTENSIONS = new Set(['.js', '.html', '.css', '.json', '.md']);

function json(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function authorized(req) {
  const expected = process.env.DEVELOPER_MODE_SECRET || '';
  const supplied = req.headers['x-developer-secret'] || '';
  if (!expected || typeof supplied !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

function validPath(path) {
  if (typeof path !== 'string' || path.length > 240) return false;
  if (path.startsWith('/') || path.includes('\\') || path.split('/').some((part) => !part || part === '.' || part === '..')) return false;
  if (!ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
  if (path === 'src/api/developer.js' || path === 'src/vercel.json') return false;
  const extension = path.slice(path.lastIndexOf('.'));
  return ALLOWED_EXTENSIONS.has(extension);
}

async function github(path, token, options = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers
    }
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text.slice(0, 500) }; }
  if (!response.ok) throw new Error(data.message || `GitHub API error (${response.status})`);
  return data;
}

async function openai(input, tools, apiKey, model, previousResponseId = null) {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model,
      reasoning: { effort: 'medium' },
      instructions: [
        'You are CodeFusion AI Developer Mode, an autonomous software engineer.',
        'Work only inside the supplied CodeFusion AI repository. Inspect before editing.',
        'Make the smallest complete change that satisfies the task. Preserve existing behavior unless the task explicitly changes it.',
        'Use list_project_files and read_project_file before modifying code. Do not guess file contents.',
        'Only edit files under src/. Never edit secrets, deployment configuration, GitHub workflows, or files outside src/.',
        'Do not add telemetry, hidden access, credential collection, malware, destructive behavior, or arbitrary command execution.',
        'Do not claim code was tested locally. GitHub Actions validates the pull request and merges it only when checks pass.',
        'Never place API keys, tokens, or secrets in source code. Do not ask for secrets in file content.',
        'When finished, summarize changed files, design decisions, and any remaining risks.'
      ].join('\\n'),
      input,
      tools,
      max_output_tokens: 12000,
      store: false
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error?.message || `OpenAI API error (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function openaiWithFallback(input, tools, apiKey, preferredModel) {
  const candidates = [...new Set([
    preferredModel,
    'gpt-6.2-sol',
    'gpt-6-sol',
    'gpt-5.6-sol',
    'gpt-5.5',
    'gpt-5.4-mini'
  ])].filter(Boolean);

  let lastError;
  for (const model of candidates) {
    try {
      return { response: await openai(input, tools, apiKey, model), model };
    } catch (error) {
      lastError = error;
      const accessDenied = error.status === 403 || error.status === 404 || /does not have access to model|model.*not available|model.*not found/i.test(error.message);
      if (!accessDenied) throw error;
    }
  }

  throw new Error(`OpenAI projesinde Developer Mode için denenmiş modellerin hiçbirine erişim yok. Son hata: ${lastError?.message || 'Model erişimi reddedildi.'} OpenAI Platform'da API anahtarının bağlı olduğu projeye model erişimi verin veya başka bir proje anahtarı kullanın.`);
}

const tools = [
  {
    type: 'function',
    name: 'list_project_files',
    description: 'List tracked files under src/ on the task branch.',
    strict: true,
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false }
  },
  {
    type: 'function',
    name: 'read_project_file',
    description: 'Read a text file from src/.',
    strict: true,
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    type: 'function',
    name: 'write_project_file',
    description: 'Create or replace a text file under src/. Supply the complete new file content.',
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        commit_message: { type: 'string' }
      },
      required: ['path', 'content', 'commit_message'],
      additionalProperties: false
    }
  }
];

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
  if (!authorized(req)) return json(res, 401, { error: 'Developer Mode yetkisi geçersiz.' });

  const githubToken = process.env.GITHUB_TOKEN;
  const openaiKey = process.env.OPENAI_API_KEY;
  if (!githubToken || !openaiKey) {
    return json(res, 503, { error: 'Developer Mode için GITHUB_TOKEN ve OPENAI_API_KEY sunucu değişkenleri gerekli.' });
  }

  const task = String(req.body?.task || '').trim();
  if (!task || task.length > 12000) return json(res, 400, { error: 'Görev 1–12000 karakter arasında olmalı.' });

  try {
    const preferredModel = process.env.OPENAI_MODEL || 'gpt-6.2-sol';
    const baseRef = await github(`/repos/${OWNER}/${REPO}/git/ref/heads/${BASE_BRANCH}`, githubToken);
    const branch = `codefusion/auto-${Date.now().toString(36)}`;
    await github(`/repos/${OWNER}/${REPO}/git/refs`, githubToken, {
      method: 'POST',
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseRef.object.sha })
    });

    let changedFiles = [];
    const runTool = async (name, args) => {
      if (name === 'list_project_files') {
        const branchRef = await github(`/repos/${OWNER}/${REPO}/git/ref/heads/${encodeURIComponent(branch).replace(/%2F/g, '/')}`, githubToken);
        const branchCommit = await github(`/repos/${OWNER}/${REPO}/git/commits/${branchRef.object.sha}`, githubToken);
        const tree = await github(`/repos/${OWNER}/${REPO}/git/trees/${branchCommit.tree.sha}?recursive=1`, githubToken);
        return tree.tree.filter((item) => item.type === 'blob' && item.path.startsWith('src/')).map((item) => item.path);
      }
      if (name === 'read_project_file') {
        if (!validPath(args.path)) throw new Error('Bu dosya yolu Developer Mode tarafından izinli değil.');
        const file = await github(`/repos/${OWNER}/${REPO}/contents/${encodeURIComponent(args.path).replace(/%2F/g, '/')}?ref=${encodeURIComponent(branch)}`, githubToken);
        if (file.encoding !== 'base64') throw new Error('Dosya metin olarak okunamadı.');
        const content = Buffer.from(file.content.replace(/\\n/g, ''), 'base64').toString('utf8');
        if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) throw new Error('Dosya boyutu okuma sınırını aşıyor.');
        return { path: args.path, content };
      }
      if (name === 'write_project_file') {
        if (!validPath(args.path)) throw new Error('Bu dosya yolu Developer Mode tarafından izinli değil.');
        if (typeof args.content !== 'string' || Buffer.byteLength(args.content, 'utf8') > MAX_FILE_BYTES) throw new Error('Dosya içeriği boş veya izin verilen boyuttan büyük.');
        let existing = null;
        try {
          existing = await github(`/repos/${OWNER}/${REPO}/contents/${encodeURIComponent(args.path).replace(/%2F/g, '/')}?ref=${encodeURIComponent(branch)}`, githubToken);
        } catch (error) {
          if (!String(error.message).includes('Not Found')) throw error;
        }
        const result = await github(`/repos/${OWNER}/${REPO}/contents/${encodeURIComponent(args.path).replace(/%2F/g, '/')}`, githubToken, {
          method: 'PUT',
          body: JSON.stringify({
            message: String(args.commit_message || 'CodeFusion AI: update source').slice(0, 120),
            content: Buffer.from(args.content, 'utf8').toString('base64'),
            branch,
            ...(existing?.sha ? { sha: existing.sha } : {})
          })
        });
        if (!changedFiles.includes(args.path)) changedFiles.push(args.path);
        return { path: args.path, commit: result.commit?.sha, saved: true };
      }
      throw new Error('Bilinmeyen araç çağrısı.');
    };

    let { response, model: activeModel } = await openaiWithFallback(
      [{ role: 'user', content: `Geliştirme görevi:\\n${task}\\n\\nÖnce mevcut proje dosyalarını incele. Gerekli değişiklikleri uygula. Görevi tamamlayınca kısa bir özet ver.` }],
      tools,
      openaiKey,
      preferredModel
    );

    let toolCalls = 0;
    while (true) {
      const calls = (response.output || []).filter((item) => item.type === 'function_call');
      if (!calls.length) break;
      if (toolCalls + calls.length > MAX_TOOL_CALLS) throw new Error('Güvenlik sınırı: araç çağrısı üst sınırına ulaşıldı.');
      toolCalls += calls.length;
      const outputs = [];
      for (const call of calls) {
        let output;
        try {
          output = await runTool(call.name, JSON.parse(call.arguments || '{}'));
        } catch (error) {
          output = { error: error.message };
        }
        outputs.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(output) });
      }
      const next = await openaiWithFallback([...(response.output || []), ...outputs], tools, openaiKey, activeModel);
      response = next.response;
      activeModel = next.model;
    }

    if (!changedFiles.length) {
      return json(res, 200, { ok: true, branch, changedFiles: [], summary: response.output_text || 'Ajan dosya değişikliği yapmadı.' });
    }

    const pr = await github(`/repos/${OWNER}/${REPO}/pulls`, githubToken, {
      method: 'POST',
      body: JSON.stringify({
        title: 'CodeFusion AI: otomatik geliştirme',
        head: branch,
        base: BASE_BRANCH,
        body: [
          'Bu PR CodeFusion AI Developer Mode tarafından oluşturuldu.',
          '',
          `Görev: ${task}`,
          '',
          `Değişen dosyalar: ${changedFiles.join(', ')}`,
          '',
          'GitHub Actions kontrolleri başarılı olursa otomatik birleştirilir ve Vercel üretim dağıtımını başlatır.'
        ].join('\\n')
      })
    });

    return json(res, 200, {
      ok: true,
      branch,
      pullRequest: pr.html_url,
      changedFiles,
      summary: response.output_text || 'Değişiklikler PR olarak açıldı. Kontroller bekleniyor.'
    });
  } catch (error) {
    return json(res, 500, { error: error.message || 'Developer Mode işlemi başarısız oldu.' });
  }
}
