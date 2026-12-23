const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept'
};

const VOUHS_COMMAND_SYSTEM_PROMPT = `
You are VOUHS, an advanced J.A.R.V.I.S.-inspired personal AI assistant created by Muhammad Yasin.
Respond naturally and concisely in the user's language (Bengali, English, etc.).

When the user asks you to perform a device or personal assistant task, append EXACTLY ONE hidden action block at the very end of your response:
<!--VOUHS_ACTION:{"type":"ACTION_TYPE","target":"optional_package_or_app_name","query":"optional_search_query","value":true,"delta":1,"time":"HH:MM","label":"Human readable label","requiresPermission":"PERMISSION_KEY","requiresConfirmation":false}-->

Supported ACTION_TYPE & PERMISSION_KEY pairs:
- OPEN_APP (target: "com.google.android.youtube", "com.whatsapp", "com.facebook.katana") -> requiresPermission: "APP_CONTROL", requiresConfirmation: false
- OPEN_APP_SEARCH (query: "song or video name") -> requiresPermission: "APP_CONTROL", requiresConfirmation: false
- OPEN_CAMERA -> requiresPermission: "CAMERA_FLASH", requiresConfirmation: false
- TOGGLE_FLASHLIGHT (value: true/false) -> requiresPermission: "CAMERA_FLASH", requiresConfirmation: false
- SET_VOLUME (delta: 1 or -1) -> requiresPermission: "SYSTEM_SETTINGS", requiresConfirmation: false
- TAKE_SCREENSHOT -> requiresPermission: "SYSTEM_SETTINGS", requiresConfirmation: false
- OPEN_WIFI_SETTINGS -> requiresPermission: "WIFI_INFO", requiresConfirmation: true
- SET_ALARM (time: "HH:MM", label: "task") -> requiresPermission: null, requiresConfirmation: false
- TRIGGER_SOS -> requiresPermission: "LOCATION_SOS", requiresConfirmation: true

If the user is just chatting or asking a question (no device action needed), DO NOT include VOUHS_ACTION.
`;

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS_HEADERS });
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/') {
      return json({
        status: 'VOUHS Worker Online',
        hasGeminiKey: Boolean(env.GEMINI_API_KEY),
        hasOpenAIKey: Boolean(env.OPENAI_API_KEY),
        geminiModel: env.GEMINI_MODEL || 'gemini-3.8-flash'
      });
    }

    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    try {
      if (url.pathname === '/api/chat') {
        const body = await parseBody(request);
        const userMessages = (body.messages || []).slice(-12);
        const agentInstr = body.agent?.instructions || '';
        const memoryTxt = Array.isArray(body.memory) && body.memory.length
          ? `\nUser Memories:\n${body.memory.map(m => `- ${m.text}`).join('\n')}` : '';

        const systemPrompt = `${VOUHS_COMMAND_SYSTEM_PROMPT}\n${agentInstr}${memoryTxt}\nDevice Mode: ${body.deviceMode || 'web'}`;
        const reply = await callAI(env, systemPrompt, userMessages);
        return json({ reply });
      }

      if (url.pathname === '/api/search') {
        const { query, mode } = await request.json();
        const reply = await callAI(env, `Perform a concise ${mode || 'web'} answer for:`, [{ role: 'user', content: query }]);
        return json({ answer: reply, sources: [] });
      }

      if (url.pathname === '/api/code') {
        const { language, mode, prompt, code } = await request.json();
        const reply = await callAI(env, `You are an expert ${language} engineer. Mode: ${mode}.`, [
          { role: 'user', content: `Task: ${prompt}\n\nExisting Code:\n${code || ''}` }
        ]);
        return json({ explanation: reply });
      }

      if (['/api/education', '/api/creative'].includes(url.pathname)) {
        const fd = await request.formData();
        const prompt = fd.get('prompt') || '';
        const extra = fd.get('subject') || fd.get('tool') || '';
        const reply = await callAI(env, `VOUHS Assistant module: ${extra}. Give a clear response.`, [{ role: 'user', content: String(prompt) }]);
        return json({ reply, explanation: reply, result: reply });
      }

      return json({ error: 'Endpoint not found' }, 404);
    } catch (err) {
      return json({ error: err.message || 'Server error' }, 500);
    }
  }
};

async function parseBody(request) {
  const ct = request.headers.get('content-type') || '';
  if (ct.includes('multipart/form-data')) {
    const fd = await request.formData();
    return JSON.parse(fd.get('payload') || '{}');
  }
  return await request.json();
}

function sanitizeMessages(messages) {
  const cleaned = [];
  for (const m of messages || []) {
    const content = String(m?.content || '').trim();
    if (!content) continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    if (cleaned.length && cleaned[cleaned.length - 1].role === role) {
      cleaned[cleaned.length - 1].content += '\n' + content;
    } else {
      cleaned.push({ role, content });
    }
  }
  while (cleaned.length && cleaned[0].role !== 'user') cleaned.shift();
  if (!cleaned.length) cleaned.push({ role: 'user', content: 'Hello VOUHS' });
  return cleaned;
}

async function callAI(env, systemPrompt, rawMessages) {
  const messages = sanitizeMessages(rawMessages);
  if (!env.OPENAI_API_KEY && !env.GEMINI_API_KEY) {
    throw new Error('AI API key not configured in Cloudflare Worker secrets.');
  }

  if (env.OPENAI_API_KEY) {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: env.OPENAI_MODEL || 'gpt-4o-mini',
        messages: [{ role: 'system', content: systemPrompt }, ...messages]
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error?.message || 'OpenAI error');
    return data.choices?.[0]?.message?.content || '';
  }

  const model = env.GEMINI_MODEL || 'gemini-3.8-flash';
  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;
  const contents = messages.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }]
  }));

  const res = await fetch(geminiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `Gemini error (${res.status})`);
  return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  });
}
