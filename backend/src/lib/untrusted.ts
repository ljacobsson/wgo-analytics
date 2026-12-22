/**
 * The tags the agents' prompts use to say where text came from (the website, Google, AI providers, browsers, the
 * owners). Text from outside can't open or close one of them: a "</ai_answers>" inside an AI answer would otherwise
 * let what follows read as WGO's own text. The tag is kept readable, with a different bracket.
 */
const TAGS = /<\s*(\/?)\s*(site_content|ai_answers|brand_description|company_context|project_instructions|telemetry|google_data|development_session|dispatch_instructions)\b/gi;

export const defang = (s: string) => s.replace(TAGS, '‹$1$2');
