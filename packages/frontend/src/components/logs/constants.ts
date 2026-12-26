// @ts-ignore
import antigravityLogo from '../../assets/antigravity.svg';
// @ts-ignore
import chatLogo from '../../assets/chat.svg';
// @ts-ignore
import geminiLogo from '../../assets/gemini.svg';
// @ts-ignore
import messagesLogo from '../../assets/messages.svg';
// @ts-ignore
import ollamaLogo from '../../assets/ollama.svg';
// @ts-ignore
import responsesLogo from '../../assets/responses.svg';

export const API_LOGOS: Record<string, string> = {
  messages: messagesLogo,
  antigravity: antigravityLogo,
  chat: chatLogo,
  gemini: geminiLogo,
  responses: responsesLogo,
  'openai-responses': responsesLogo,
  ollama: ollamaLogo,
  // pi-ai/OAuth outgoing API types
  'google-generative-ai': geminiLogo,
  'openai-completions': chatLogo,
  'anthropic-messages': messagesLogo,
};

export const PI_AI_OUTGOING_TYPES: Record<string, true> = {
  'google-generative-ai': true,
  'openai-completions': true,
  'anthropic-messages': true,
  'openai-responses': true,
};
