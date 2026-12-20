//@name ro_probe
//@display-name RO probe (what this RisuAI can do)
//@api 3.0
//@version 0.2.0

// A diagnostic plugin for the Roleplay Orchestrator port to RisuAI (docs/adr/0010-mechanisms-into-the-client.md).
// It changes nothing in the chat: every request passes through untouched. It records
//   - the runtime (API version, platform) and which plugin API calls this build has;
//   - the shape of the last requests (role, length and the first words of each message, the request mode),
//     to see where the player's message sits among a preset's blocks;
//   - on a button press only, one tiny call to the auxiliary model through RisuAI's own settings (runLLMModel).
// Open it from the settings menu ("RO probe"), press "Copy" and send the text to the developer.

(async () => {
  const report = { loadedAt: new Date().toISOString(), runtime: null, api: {}, requests: [], auxTest: null };
  const names = ['runLLMModel', 'addRisuReplacer', 'addProvider', 'addRisuChatListener', 'getCharacter', 'getChatFromIndex', 'getCurrentCharacterIndex', 'getCurrentChatIndex', 'getCurrentLorebookEntries', 'nativeFetch', 'saveSecretHeader', 'registerSetting', 'registerButton', 'getRuntimeInfo', 'requestPluginPermission', 'parseRisuChat'];
  for (const n of names) report.api[n] = typeof risuai[n];
  report.api.pluginStorage = typeof risuai.pluginStorage;
  try {
    if (typeof risuai.getRuntimeInfo === 'function') report.runtime = await risuai.getRuntimeInfo();
  } catch (e) {
    report.runtime = { error: String(e) };
  }
  try {
    const kept = await risuai.pluginStorage.getItem('requests');
    if (Array.isArray(kept)) report.requests = kept;
  } catch {
    // No storage on this build: the shapes are kept for this session only.
  }

  const head = (s) => String(s ?? '').replace(/\s+/g, ' ').slice(0, 48);
  report.replacerCalls = 0;
  // Records each request's shape and returns the messages unchanged.
  const onRequest = async (messages, type) => {
    report.replacerCalls++;
    try {
      const shape = {
        at: new Date().toISOString(),
        mode: type,
        count: messages.length,
        messages: messages.map((m, i) => ({ i, role: m.role, chars: String(m.content ?? '').length, head: head(m.content) })),
      };
      report.requests = [shape, ...report.requests].slice(0, 4);
      await risuai.pluginStorage.setItem('requests', report.requests);
    } catch {
      // Never break the player's request because of the probe.
    }
    return messages;
  };
  try {
    // addRisuReplacer resolves even when the player declines the permission, so ask for it explicitly too.
    report.replacerPermission = typeof risuai.requestPluginPermission === 'function' ? await risuai.requestPluginPermission('replacer') : 'unknown';
    await risuai.addRisuReplacer('beforeRequest', onRequest);
    report.replacer = 'registered';
  } catch (e) {
    report.replacer = `failed: ${String(e)}`;
  }

  // runLLMModel answers with a string, or with { type: 'streaming', result: ReadableStream } on some builds,
  // whose chunks map an index to the text so far; this reads either into the final text.
  const textOf = async (r) => {
    if (typeof r === 'string') return { kind: 'string', text: r };
    if (r && typeof r.result === 'string') return { kind: r.type, text: r.result };
    if (r && r.result && typeof r.result.getReader === 'function') {
      const reader = r.result.getReader();
      let last = '';
      let chunks = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks++;
        if (typeof value === 'string') last += value;
        else if (value && typeof value === 'object') last = Object.values(value).map(String).join('');
      }
      return { kind: `${r.type} (${chunks} chunks)`, text: last };
    }
    return { kind: 'unknown', text: JSON.stringify(r).slice(0, 300) };
  };

  const render = () => {
    const text = JSON.stringify(report, null, 1);
    document.body.innerHTML = `
      <div style="font-family:sans-serif;padding:12px;color:#ddd;background:#1e1e24;min-height:100vh;box-sizing:border-box">
        <h3 style="margin:0 0 8px">RO probe</h3>
        <p style="margin:0 0 8px;font-size:13px">Send a message in a chat first, then press Copy and send the text to the developer. The aux test makes one tiny call to your auxiliary model.</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <button id="copy">Copy</button><button id="aux">Test aux model call</button><button id="close">Close</button>
        </div>
        <textarea id="out" style="width:100%;height:70vh;font-size:11px;background:#111;color:#ddd">${text.replace(/</g, '&lt;')}</textarea>
      </div>`;
    document.getElementById('close').onclick = () => risuai.hideContainer();
    document.getElementById('copy').onclick = async () => {
      const out = document.getElementById('out');
      out.select();
      try {
        await navigator.clipboard.writeText(out.value);
      } catch {
        document.execCommand('copy');
      }
    };
    document.getElementById('aux').onclick = async () => {
      report.auxTest = { started: new Date().toISOString() };
      render();
      try {
        if (typeof risuai.runLLMModel !== 'function') throw new Error('runLLMModel is not available in this build');
        const t0 = Date.now();
        const r = await risuai.runLLMModel({ messages: [{ role: 'user', content: 'Reply with exactly one word: ok' }], mode: 'otherAx' });
        const read = await textOf(r);
        report.auxTest = { ok: true, model: r && r.model, modelLabel: r && r.modelLabel, kind: read.kind, text: read.text.slice(0, 200), ms: Date.now() - t0 };
      } catch (e) {
        report.auxTest = { ok: false, error: String(e).slice(0, 400) };
      }
      render();
    };
  };

  await risuai.registerSetting('RO probe', async () => {
    await risuai.showContainer('fullscreen');
    render();
  }, '🔎', 'html', 'ro-probe');
})();
