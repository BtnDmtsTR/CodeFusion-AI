export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ error: 'Gemini API anahtarı sunucuda bulunamadı.' });
  }

  try {
    const body = req.body || {};
    if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 40) {
      return res.status(400).json({ error: 'Geçersiz sohbet verisi.' });
    }

    // Keep recent context only. Older messages increase prompt processing time unnecessarily.
    const recentMessages = body.messages.slice(-12);
    let remainingChars = 24000;
    const boundedMessages = recentMessages.map((message) => ({ ...message, content: String(message.content || '') }));
    for (let index = boundedMessages.length - 1; index >= 0; index -= 1) {
      const content = boundedMessages[index].content;
      const boundedContent = remainingChars > 0 ? content.slice(-remainingChars) : '';
      boundedMessages[index].content = boundedContent;
      remainingChars = Math.max(0, remainingChars - boundedContent.length);
    }

    const latestUserMessage = [...boundedMessages].reverse().find((message) => message.role !== 'assistant');
    const latestText = String(latestUserMessage?.content || '');
    const requestsCode = /\b(kod|script|fonksiyon|class|function|debug|hata|bug|api|sql|lua|python|javascript|typescript|php|java|kotlin|react|fivem|qbcore|android|uygulama|proje|dosya)\b/i.test(latestText);
    const maxOutputTokens = requestsCode ? 4096 : (latestText.length < 180 ? 900 : 1500);

    const personality = body.personality === 'concise'
      ? 'Kısa, net ve doğrudan yanıt ver.'
      : 'Açıklayıcı ol ancak gereksiz tekrar ve uzun girişlerden kaçın.';

    const systemInstruction = [
      "Sen CodeFusion AI'sın; yazılım geliştirme ve teknik problem çözmeye öncelik ver.",
      'Seni Batuhan tasarladı. Yalnızca sorulursa yaratıcının Batuhan olduğunu söyle.',
      'Lua/FiveM/QBCore, JavaScript/TypeScript, Node.js/Discord.js, Python, PHP, Kotlin/Android, web, veritabanı, API, güvenlik, performans ve hata ayıklamada yetkin yardım sun.',
      'Kod istenince eksiksiz ve çalıştırılabilir kod ver. Mevcut davranışı kullanıcı istemedikçe değiştirme. Hata ayıklarken önce kök nedeni belirle.',
      'Bilmediğin bilgiyi uydurma; API anahtarlarını ve sırları isteme veya istemci koduna koyma.',
      personality
    ].join('\n');

    const contents = boundedMessages.map((message) => {
      const parts = [];
      if (message.content) parts.push({ text: String(message.content) });
      if (message.image && typeof message.image === 'string') {
        const match = message.image.match(/^data:(image\/[\w.+-]+);base64,(.+)$/);
        if (match) parts.push({ inline_data: { mime_type: match[1], data: match[2] } });
      }
      return { role: message.role === 'assistant' ? 'model' : 'user', parts };
    });

    const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const requestBody = {
      system_instruction: { parts: [{ text: systemInstruction }] },
      contents,
      generationConfig: {
        temperature: 0.25,
        maxOutputTokens,
        candidateCount: 1
      }
    };

    if (body.webSearch) requestBody.tools = [{ google_search: {} }];

    const upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody)
    });

    if (!upstream.ok) {
      const detail = await upstream.text();
      return res.status(upstream.status).json({ error: `Gemini API hatası: ${detail.slice(0, 700)}` });
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const sendProviderEvent = (line) => {
      if (!line.startsWith('data:')) return;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') return;
      try {
        const chunk = JSON.parse(raw);
        const text = (chunk.candidates?.[0]?.content?.parts || [])
          .map((part) => part.text || '')
          .join('');
        if (text) res.write(`data: ${JSON.stringify({ text })}\n\n`);
        const finishReason = chunk.candidates?.[0]?.finishReason;
        if (finishReason && !['STOP', 'MAX_TOKENS'].includes(finishReason)) {
          res.write(`data: ${JSON.stringify({ error: `Yanıt sonlandırıldı: ${finishReason}` })}\n\n`);
        }
      } catch {
        // Ignore malformed provider events without interrupting the stream.
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) sendProviderEvent(line.trim());
    }

    if (buffer.trim()) sendProviderEvent(buffer.trim());
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (error) {
    if (!res.headersSent) {
      return res.status(500).json({ error: error.message || 'Sunucu hatası.' });
    }
    res.write(`data: ${JSON.stringify({ error: error.message || 'Yanıt akışı kesildi.' })}\n\n`);
    res.end();
  }
}
