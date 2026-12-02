function validatePlainLanguagePrompt(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    return {
      ok: false,
      error: 'Please type what you want to do—for example, "show active promotions" or "create a 15% off order promotion".',
    };
  }
  if (text.length > 1500) {
    return {
      ok: false,
      error: 'Your message is a bit too long. Please keep it under 1500 characters.',
    };
  }
  return { ok: true, text };
}

function setExampleChatPrompt(sampleText) {
  const input = document.getElementById('chatInput');
  if (!input) return;
  input.value = sampleText;
  input.focus();
}