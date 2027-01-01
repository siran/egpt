// config-catalog.mjs — the options of config.yaml as DATA, for GET/PUT /app/config (src/spine/app-config.mjs) and the
// app's Node settings page. Documentation in prose stays in config-schema.mjs; this is what a program can use.
// `default` is what the CODE applies when the key is unset (null: unset, nothing assumed); tests/config-catalog.test.mjs
// checks each against the code. Whether a change needs a restart is not typed here: config-swap.mjs isRestartKey says it.
// A later part adds groups by adding entries and taking their keys out of NOT_YET.
import { SYSTEM_MESSAGES, languagePack } from '../src/tools/template.mjs';
import { AUTO_MODES } from '../src/auto-mode.mjs';
import { ACCESS_LEVELS } from '../src/spine/permission-levels.mjs';
import { isLocalAgent } from '../src/spine/router.mjs';

export const GROUPS = [
  { id: 'voice', title: { en: 'Voice and transcription', es: 'Voz y transcripción' } },
  { id: 'agents', title: { en: 'Beings', es: 'Asistentes' } },
  { id: 'thinking', title: { en: 'Thinking train and dispatch', es: 'Señales de «pensando» y reparto' } },
  { id: 'replies', title: { en: 'Replies and channels', es: 'Respuestas y canales' } },
  { id: 'messages', title: { en: 'System messages', es: 'Mensajes del sistema' } },
  { id: 'compaction', title: { en: 'Compaction', es: 'Compactación' } },
  { id: 'node', title: { en: 'This node', es: 'Este nodo' } },
  { id: 'updates', title: { en: 'Updates and restarts', es: 'Actualizaciones y reinicios' } },
  { id: 'safety', title: { en: 'Safety limits', es: 'Límites de seguridad' } },
  { id: 'sessions', title: { en: 'Sessions and helpers', es: 'Sesiones y ayudantes' } },
  { id: 'posts', title: { en: 'Signatures, split and messages', es: 'Firmas, split y mensajes' } },
  { id: 'sync', title: { en: 'Sync between nodes', es: 'Sincronización entre nodos' } },
  { id: 'machine', title: { en: 'This machine', es: 'Esta máquina' } },
  { id: 'accounts', title: { en: 'Accounts and connections', es: 'Cuentas y conexiones' } },
  { id: 'people', title: { en: 'Who may use this node', es: 'Quién puede usar este nodo' } },
  { id: 'web', title: { en: 'App, web chat and console', es: 'App, chat web y consola' } },
  { id: 'schedules', title: { en: 'Schedules, timelines and outboxes', es: 'Horarios, líneas de tiempo y salidas' } },
  { id: 'services', title: { en: 'Radio, email, booking and sign-in', es: 'Radio, correo, reservas e inicio de sesión' } },
];

// o(path, type, default, label [en, es], help [en, es], more)
const o = (path, type, def, label, help, more = {}) => ({ path, type, default: def, label: { en: label[0], es: label[1] }, help: { en: help[0], es: help[1] }, ...more });
const ms = { unit: 'ms' };
const adv = { advanced: true };
const cut = { advanced: true, confirm: true };
const secret = { secret: true };
const personal = { personal: true };
const names = (en, es) => ({ choiceLabels: { en, es } });
const outside = { outside: true };   // read by a script of its own, not by the spine
const present = { ifPresent: true };   // older keys: listed only while the file holds one

const voice = [
  o('transcription_service.enabled', 'switch', true, ['Transcribe voice notes', 'Transcribir notas de voz'], ['Voice notes are heard: transcribed for the beings and the log.', 'Las notas de voz se escuchan: se transcriben para los asistentes y el registro.']),
  o('transcription_service.posts_back', 'switch', false, ['Post the transcript in the chat', 'Publicar la transcripción en el chat'], ['Says the 👂 transcript in the chat. Chats can override it.', 'Escribe la transcripción 👂 en el chat. Cada chat puede cambiarlo.']),
  o('transcription_service.posts_back_delay_ms', 'number', 300000, ['Delay before the 👂 post', 'Espera antes de publicar el 👂'], ['How long after a note before its transcript is posted. 0: at once. -1: never.', 'Cuánto después de la nota se publica su transcripción. 0: enseguida. -1: nunca.'], { ...ms, int: true }),
  o('transcription_service.listening_reaction', 'choice', false, ['🎧 while transcribing', '🎧 mientras transcribe'], ['Puts 🎧 on a voice note while this node decodes it.', 'Pone 🎧 en una nota de voz mientras este nodo la transcribe.'], { choices: [false, true, 'operator'], ...names(['Off', 'Every note', 'Only mine'], ['No', 'En todas', 'Solo las mías']) }),
  o('transcription_service.use_config', 'choice', null, ['Transcription profile', 'Perfil de transcripción'], ['Which profile of transcription_service this node uses.', 'Qué perfil de transcription_service usa este nodo.'], { choices: (cfg) => profiles(cfg.transcription_service), ...adv }),
  o('transcription_service.echo.timeout_ms', 'number', 20000, ['Wait for the other node’s 👂', 'Espera al 👂 del otro nodo'], ['With two nodes on one account: how long the second waits before posting the transcript itself.', 'Con dos nodos en una cuenta: cuánto espera el segundo antes de publicar él la transcripción.'], { ...ms, int: true, min: 0, fallback: ['echo_timeout_ms'], ...adv }),
  o('transcription_service.echo.peer_priority', 'list', null, ['Nodes that may post the 👂', 'Nodos que pueden publicar el 👂'], ['Node names sharing this account, this one included. Unset: only this node.', 'Nombres de los nodos que comparten la cuenta, incluido este. Sin valor: solo este.'], { fallback: ['echo_priority', 'peer_nodes'], ...adv }),
  o('echo_priority', 'list', null, ['Nodes that may post the 👂 (old key)', 'Nodos que pueden publicar el 👂 (clave antigua)'], ['Replaced by the profile above.', 'Sustituida por la de arriba.'], { ...present, ...adv }),
  o('echo_timeout_ms', 'number', 20000, ['Wait for the other node’s 👂 (old key)', 'Espera al 👂 del otro nodo (clave antigua)'], ['Replaced by the setting above.', 'Sustituida por la de arriba.'], { ...ms, int: true, min: 0, ...present, ...adv }),
  o('echo', 'switch', true, ['This node posts 👂', 'Este nodo publica 👂'], ['Off: notes are transcribed and logged, never posted by this node.', 'Apagado: las notas se transcriben y registran, este nodo nunca las publica.']),
  o('echo_max_age_ms', 'number', 3600000, ['Oldest note still posted', 'Antigüedad máxima para publicar'], ['A note older than this is not posted back. 0: no limit.', 'Una nota más antigua que esto no se publica. 0: sin límite.'], { ...ms, int: true }),
  o('echo_coverage_similarity', 'number', 0.6, ['Same-transcript threshold', 'Umbral de transcripción repetida'], ['If a reply already shares this fraction of words, this node does not post it again.', 'Si una respuesta ya comparte esta fracción de palabras, este nodo no la publica otra vez.'], { min: 0, max: 1, ...adv }),
  o('transcription_open', 'text', null, ['Line above the 👂', 'Línea sobre el 👂'], ['Added above the posted transcript. Unset: nothing.', 'Se añade encima de la transcripción publicada. Sin valor: nada.'], { multiline: true }),
  o('transcription_close', 'text', null, ['Line below the 👂', 'Línea bajo el 👂'], ['Added below the posted transcript. Unset: nothing.', 'Se añade debajo de la transcripción publicada. Sin valor: nada.'], { multiline: true }),
  o('transcription.cli.command', 'text', 'whisper-cli', ['Local whisper program', 'Programa whisper local'], ['Used when the profile names no cli of its own.', 'Se usa cuando el perfil no define su propio cli.'], adv),
  o('transcription.cli.model_path', 'text', null, ['Local whisper model file', 'Archivo del modelo whisper local'], ['The model the local program loads.', 'El modelo que carga el programa local.'], adv),
  o('transcription.cli.language', 'text', null, ['Spoken language (local)', 'Idioma hablado (local)'], ['Two-letter code, e.g. es. Unset: whisper’s own choice.', 'Código de dos letras, p. ej. es. Sin valor: lo que elija whisper.'], adv),
  o('transcription.cli.ffmpeg_command', 'text', 'ffmpeg', ['ffmpeg program', 'Programa ffmpeg'], ['Converts audio before local transcription.', 'Convierte el audio antes de transcribirlo en local.'], adv),
  o('transcription.server.token', 'text', null, ['Transcription shared secret', 'Secreto de transcripción'], ['Signs requests between this node and the transcriber.', 'Firma las peticiones entre este nodo y el transcriptor.'], { ...secret, ...adv }),
  o('transcriptor.enabled', 'switch', false, ['Transcribe for other nodes', 'Transcribir para otros nodos'], ['This machine answers transcription requests.', 'Esta máquina atiende peticiones de transcripción.'], adv),
  o('transcriptor.port', 'number', 23390, ['Transcriber port', 'Puerto del transcriptor'], ['Port the transcriber listens on.', 'Puerto en el que escucha el transcriptor.'], { int: true, min: 1, max: 65535, ...adv }),
  o('transcriptor.bind', 'text', '127.0.0.1', ['Transcriber listen address', 'Dirección de escucha del transcriptor'], ['127.0.0.1: this machine only. Never expose it to the internet.', '127.0.0.1: solo esta máquina. No lo expongas a internet.'], cut),
  o('transcription.cli.audio_ctx', 'choice', null, ['Shorter window for short notes', 'Ventana corta para notas cortas'], ['auto: faster on short notes. Unset: the full window.', 'auto: más rápido en notas cortas. Sin valor: la ventana completa.'], { choices: ['auto'], ...adv }),
  o('transcription.cli.anti_repetition', 'switch', true, ['Stop repeated phrases (local)', 'Evitar frases repetidas (local)'], ['Passes whisper the flags against loops.', 'Pasa a whisper las opciones contra bucles.'], adv),
  o('transcription.cli.extra_args', 'list', null, ['Extra whisper arguments', 'Argumentos extra de whisper'], ['One per line.', 'Uno por línea.'], cut),
  o('transcriptor.server.enabled', 'switch', false, ['Keep the model loaded', 'Mantener el modelo cargado'], ['The transcriber runs its own whisper-server.', 'El transcriptor ejecuta su propio whisper-server.'], adv),
  o('transcriptor.server.command', 'text', null, ['whisper-server program', 'Programa whisper-server'], ['Path of the program it starts.', 'Ruta del programa que arranca.'], cut),
  o('transcriptor.server.model', 'text', null, ['Model it loads', 'Modelo que carga'], ['Unset: the local whisper model file.', 'Sin valor: el archivo del modelo local.'], adv),
  o('transcriptor.server.host', 'text', '127.0.0.1', ['whisper-server address', 'Dirección de whisper-server'], ['Where it listens.', 'Dónde escucha.'], adv),
  o('transcriptor.server.port', 'number', 8089, ['whisper-server port', 'Puerto de whisper-server'], ['Its port.', 'Su puerto.'], { int: true, min: 1, max: 65535, ...adv }),
  o('transcriptor.server.language', 'text', null, ['Spoken language (server)', 'Idioma hablado (servidor)'], ['Unset: the local one’s.', 'Sin valor: el del programa local.'], adv),
  o('transcriptor.server.extra_args', 'list', null, ['Extra server arguments', 'Argumentos extra del servidor'], ['One per line.', 'Uno por línea.'], cut),
  o('transcriptor.server.anti_repetition', 'switch', true, ['Stop repeated phrases (server)', 'Evitar frases repetidas (servidor)'], ['Passes the flags against loops.', 'Pasa las opciones contra bucles.'], adv),
  o('synthesizer.kokoro.python', 'text', null, ['Kokoro’s Python', 'Python de Kokoro'], ['Unset: Piper’s own.', 'Sin valor: el de Piper.'], cut),
  o('synthesizer.kokoro.dir', 'text', null, ['Kokoro model folder', 'Carpeta del modelo Kokoro'], ['Unset: inside the Piper folder.', 'Sin valor: dentro de la carpeta de Piper.'], adv),
  o('voice_service.use_config', 'choice', null, ['Voice profile', 'Perfil de voz'], ['Which profile of voice_service renders voice replies.', 'Qué perfil de voice_service genera las respuestas habladas.'], { choices: (cfg) => profiles(cfg.voice_service), ...adv }),
  o('synthesizer.enabled', 'switch', false, ['Speak for other nodes', 'Sintetizar voz para otros nodos'], ['This machine renders voice for other nodes.', 'Esta máquina genera voz para otros nodos.'], adv),
  o('synthesizer.engine', 'choice', 'piper', ['Voice engine', 'Motor de voz'], ['The speech engine of this machine’s synthesizer.', 'El motor de habla del sintetizador de esta máquina.'], { choices: ['piper', 'kokoro'], ...adv }),
  o('synthesizer.kokoro.voice', 'text', 'ef_dora', ['Kokoro voice', 'Voz de Kokoro'], ['Voice name used by the kokoro engine.', 'Nombre de la voz del motor kokoro.'], adv),
  o('synthesizer.kokoro.lang', 'text', 'es', ['Kokoro language', 'Idioma de Kokoro'], ['Language used by the kokoro engine.', 'Idioma del motor kokoro.'], adv),
  o('synthesizer.ffmpeg_command', 'text', 'ffmpeg', ['ffmpeg for voice', 'ffmpeg para la voz'], ['Encodes the rendered voice.', 'Codifica la voz generada.'], adv),
  o('synthesizer.port', 'number', 23391, ['Synthesizer port', 'Puerto del sintetizador'], ['Port the synthesizer listens on.', 'Puerto en el que escucha el sintetizador.'], { int: true, min: 1, max: 65535, ...adv }),
  o('synthesizer.bind', 'text', '127.0.0.1', ['Synthesizer listen address', 'Dirección de escucha del sintetizador'], ['127.0.0.1: this machine only. Never expose it to the internet.', '127.0.0.1: solo esta máquina. No lo expongas a internet.'], cut),
  o('synthesizer.server.token', 'text', null, ['Voice shared secret', 'Secreto de voz'], ['Signs requests between this node and the synthesizer.', 'Firma las peticiones entre este nodo y el sintetizador.'], { ...secret, ...adv }),
];
// The named profiles of a service block: its maps, minus echo (the 👂 settings).
function profiles(block) {
  return Object.entries(block ?? {}).filter(([k, v]) => k !== 'echo' && v && typeof v === 'object' && !Array.isArray(v)).map(([k]) => k);
}

const thinking = [
  o('dispatch.thinking_train', 'choice', 'emoji', ['How a turn shows it is running', 'Cómo se ve que está trabajando'], ['Emoji: a reaction on your line. Bubble: a “Thinking…” message.', 'Emoji: una reacción en tu mensaje. Burbuja: un mensaje «Pensando…».'], { choices: ['emoji', 'bubble'], ...names(['Emoji', 'Bubble'], ['Emoji', 'Burbuja']) }),
  o('dispatch.thinking_frames', 'list', 'random', ['Thinking emoji', 'Emojis de «pensando»'], ['“random”, or one emoji per line, shown in order.', '«random», o un emoji por línea, en orden.'], { word: 'random' }),
  o('dispatch.thinking_frame_ms', 'number', 2000, ['Time between emoji', 'Tiempo entre emojis'], ['How often the thinking reaction changes.', 'Cada cuánto cambia la reacción.'], { ...ms, int: true, min: 1 }),
  o('dispatch.silence_ack', 'text', '👍', ['Reaction for a silent answer', 'Reacción de respuesta en silencio'], ['Left on your line when a being chooses to say nothing. “off” or empty: none.', 'Queda en tu mensaje cuando un asistente decide no decir nada. «off» o vacío: ninguna.']),
  o('dispatch.bot_quiet', 'switch', true, ['Quiet turns for bot lines', 'Turnos silenciosos para mensajes de bots'], ['A turn a bot started shows no train and posts once, whole.', 'Un turno iniciado por un bot no muestra señales y publica una sola vez, entero.']),
  o('dispatch.auto_default_mode', 'choice', 'mention', ['Default reply mode', 'Modo de respuesta por defecto'], ['For chats and beings that set none. “on”: every being answers every line. “off”: nobody answers.', 'Para chats y asistentes que no fijan otro. «on»: todos contestan a todo. «off»: nadie contesta.'], { choices: ['on', 'auto', 'mute', 'mention-direct', 'mention', 'accum', 'off'], fallback: ['whatsapp.auto_e_default'], ...cut }),
  o('dispatch.auto_paused', 'switch', false, ['Pause all replies', 'Pausar todas las respuestas'], ['No being answers anywhere while this is on.', 'Ningún asistente contesta en ningún sitio mientras esté activo.'], { fallback: ['whatsapp.auto_e_paused'], ...cut }),
  o('dispatch.address_without_at', 'switch', true, ['Call a being without “@”', 'Llamar a un asistente sin «@»'], ['“e hello” at the start of a line calls e.', '«e hola» al principio de un mensaje llama a e.']),
  o('dispatch.stranger_agent', 'pairs', null, ['Who answers a stranger', 'Quién contesta a un desconocido'], ['One line per connection: connection: agent. e.g. secondary: e', 'Una línea por conexión: conexión: agente. P. ej. secondary: e'], cut),
  o('dispatch.react_without_mouth', 'choice', 'ear', ['Reactions where the second account is absent', 'Reacciones donde falta la segunda cuenta'], ['ear: react from your account. none: no reaction.', 'ear: reacciona desde tu cuenta. none: sin reacción.'], { choices: ['ear', 'none'], ...adv }),
  o('dispatch.own_reaction_ttl_ms', 'number', 60000, ['Remember own reactions for', 'Recordar las reacciones propias'], ['So the node ignores the echo of its own reactions.', 'Para que el nodo ignore el eco de sus reacciones.'], { ...ms, int: true, min: 1, ...adv }),
  o('dispatch.own_reaction_cap', 'number', 500, ['Own reactions remembered', 'Reacciones propias recordadas'], ['The oldest are forgotten first.', 'Se olvidan primero las más antiguas.'], { int: true, min: 1, ...adv }),
];

const replies = [
  o('reply_in_side_group', 'switch', false, ['Reply in a side group', 'Responder en un grupo aparte'], ['In groups, replies go to a “SI+” group instead of the chat. Chats can override it.', 'En los grupos, las respuestas van a un grupo «SI+» y no al chat. Cada chat puede cambiarlo.']),
  o('public_commands', 'list', ['split', 'send', 'end', 'side', 'secret'], ['Commands anyone may run', 'Órdenes que cualquiera puede usar'], ['One per line. All other commands are yours only.', 'Una por línea. Las demás son solo tuyas.'], adv),
  o('log_to_group', 'text', null, ['Log channel', 'Canal de registro'], ['Chat name or id that gets one line per command and the node’s notices.', 'Nombre o id del chat que recibe una línea por orden y los avisos del nodo.']),
  o('admin_channel', 'text', null, ['Admin channel', 'Canal de administración'], ['Chat where the node posts its own notices and browser links.', 'Chat donde el nodo publica sus avisos y enlaces del navegador.']),
  o('advice_channel', 'text', null, ['Advice channel', 'Canal de consejos'], ['Chat a being’s request for advice is posted to.', 'Chat donde se publica la petición de consejo de un asistente.']),
  o('default_network', 'text', null, ['Network for chat names', 'Red para nombres de chat'], ['Where a bare chat name above is looked up first, e.g. telegram.', 'Dónde se busca primero un nombre de chat, p. ej. telegram.'], adv),
  o('config_chat.network_order', 'list', ['telegram', 'whatsapp', 'telegram-bot'], ['Networks tried, in order', 'Redes que se prueban, en orden'], ['telegram, whatsapp, telegram-bot: one per line.', 'telegram, whatsapp, telegram-bot: una por línea.'], adv),
  o('config_chat.exact', 'switch', true, ['Exact chat names', 'Nombres de chat exactos'], ['Off: a single close match is accepted.', 'Apagado: se acepta una única coincidencia parecida.'], adv),
];

// system_messages: one option per kind of line, from template.mjs; the default is the text of the node's language pack
// (app-config.mjs puts it in), else en_US's. "" = that line is not posted.
const MESSAGE_LABELS = {
  command_audit: ['A command was run', 'Se usó una orden'], going_down: ['Going down', 'Apagándose'], started: ['Started', 'Arrancó'],
  back_up: ['Back up', 'De vuelta'], pending_updates: ['Updates waiting', 'Actualizaciones pendientes'],
  egpt_update_notice: ['eGPT update', 'Actualización de eGPT'], egpt_update_stuck: ['eGPT update stuck', 'Actualización de eGPT atascada'],
  beeper_update_notice: ['Beeper update downloaded', 'Actualización de Beeper descargada'], beeper_update_start: ['Beeper update starting', 'Empieza la actualización de Beeper'],
  beeper_update_result: ['Beeper update result', 'Resultado de la actualización de Beeper'], beeper_update_refused: ['Beeper update not started', 'Actualización de Beeper no iniciada'],
  beeper_connection_gone: ['Beeper connection lost', 'Conexión de Beeper perdida'], beeper_connection_back: ['Beeper connection back', 'Conexión de Beeper recuperada'],
  media_flood: ['Media flood', 'Avalancha de archivos'], send_rate_guard: ['Send limit paused a chat', 'El límite de envío pausó un chat'],
  lag_probe: ['Node is slow', 'El nodo va lento'], undelivered: ['Not delivered', 'No entregado'],
  secret_changed: ['A secret changed', 'Cambió un secreto'], secret_opened: ['Secrets page opened', 'Se abrió la página de secretos'],
  public_error: ['A public being failed', 'Falló un asistente público'], drain_waiting: ['Restart is waiting', 'El reinicio está esperando'],
  config_refused: ['Settings change refused', 'Cambio de ajustes rechazado'], sync_refused: ['Sync stays off', 'La sincronización sigue apagada'],
  config_returned: ['A saved file taken back', 'Archivo guardado revertido'], folder_mixed: ['Two chats in one folder', 'Dos chats en una carpeta'], untranscribed_notes: ['Voice notes without text', 'Notas de voz sin texto'],
  background_unanswered: ['Background work unanswered', 'Trabajo en segundo plano sin respuesta'], login_captcha: ['Sign-in blocked by a captcha', 'Inicio de sesión bloqueado por un captcha'],
  compacted: ['Context compacted', 'Contexto compactado'], compaction_frame: ['Compaction warning frame', 'Marco del aviso de compactación'],
};
const message = (kind) => {
  const vars = Object.keys(SYSTEM_MESSAGES[kind].vars).map((v) => `{${v}}`).join(' ');
  const label = MESSAGE_LABELS[kind] ?? [kind, kind];
  return o(`system_messages.${kind}`, 'text', languagePack('en_US')[kind], label,
    [`Can use: ${vars}. Empty: the line is not posted.`, `Admite: ${vars}. Vacío: la línea no se publica.`], { multiline: true });
};
const messages = [
  o('language', 'choice', 'en_US', ['Language of system messages', 'Idioma de los mensajes del sistema'], ['Not the language beings reply in.', 'No es el idioma en que responden los asistentes.'], { choices: ['en_US', 'es_VE'] }),
  ...Object.keys(SYSTEM_MESSAGES).map(message),
];

const compaction = [
  o('compaction.enabled', 'switch', true, ['Compact long conversations', 'Compactar conversaciones largas'], ['Summarises a conversation’s context when it grows too large.', 'Resume el contexto de una conversación cuando crece demasiado.']),
  o('compaction.ratio', 'size', 0.2, ['Compact above', 'Compactar a partir de'], ['A share of the window (0.2 or 20%) or tokens (400k).', 'Una fracción de la ventana (0.2 o 20%) o tokens (400k).']),
  o('compaction.critical_ratio', 'size', null, ['Compact at once above', 'Compactar ya a partir de'], ['No waiting for quiet past this. Unset: always wait.', 'Por encima no espera a que haya silencio. Sin valor: siempre espera.']),
  o('compaction.warn_gap', 'size', 0.03, ['Warn this much earlier', 'Avisar con este margen'], ['The handoff and warning come this far below the compact point. 0: none.', 'El relevo y el aviso llegan este margen antes. 0: ninguno.'], { zero: true }),
  o('compaction.cooling', 'duration', '2m', ['Quiet time before compacting', 'Silencio antes de compactar'], ['e.g. 2m, 90s, 3h.', 'p. ej. 2m, 90s, 3h.'], { fallback: ['compaction.cooling_ms'] }),
  o('compaction.cooling_ms', 'number', null, ['Quiet time in milliseconds (old key)', 'Silencio en milisegundos (clave antigua)'], ['Replaced by the setting above.', 'Sustituida por la de arriba.'], { ...ms, int: true, min: 0, ...present, ...adv }),
  o('compaction.idle_after', 'duration', null, ['Compact an idle conversation after', 'Compactar una conversación parada tras'], ['Unset: off.', 'Sin valor: apagado.']),
  o('compaction.alert_before', 'duration', null, ['Alert this long before', 'Avisar con esta antelación'], ['A second warning ahead of the compaction. Unset: none.', 'Un segundo aviso antes de compactar. Sin valor: ninguno.']),
  o('compaction.notice', 'choice', 'log', ['Where the notices go', 'Dónde van los avisos'], ['The log channel or the conversation itself.', 'El canal de registro o la propia conversación.'], { choices: ['log', 'chat'], ...names(['Log channel', 'The chat'], ['Canal de registro', 'El chat']) }),
  o('compaction.compact_after_handoff', 'switch', true, ['Compact right after the handoff', 'Compactar justo tras el relevo'], ['Off: wait until the compact point.', 'Apagado: espera al punto de compactación.']),
  o('compaction.handoff_prompt', 'text', null, ['Instruction before compacting', 'Instrucción antes de compactar'], ['Asks the being to write a handoff. Can use {agent} {YYMMDD-HHMM}. Unset: no handoff.', 'Pide al asistente un relevo. Admite {agent} {YYMMDD-HHMM}. Sin valor: sin relevo.'], { multiline: true }),
  o('compaction.welcome', 'text', null, ['Line after compacting', 'Mensaje tras compactar'], ['Points the being at its handoff. Can use {agent} {YYMMDD-HHMM}.', 'Indica al asistente dónde está su relevo. Admite {agent} {YYMMDD-HHMM}.'], { multiline: true }),
  o('compaction.context_window', 'number', null, ['Context window (tokens)', 'Ventana de contexto (tokens)'], ['Overrides the model’s own size.', 'Sustituye el tamaño propio del modelo.'], { int: true, min: 1, ...adv }),
  o('compaction_warn_notice', 'text', 'the conversation is at {percent}%, handoff being written, compaction next. you can read the handoff here: {path}', ['Warning before compaction', 'Aviso antes de compactar'], ['Can use {agent} {percent} {path}. Empty: no warning.', 'Admite {agent} {percent} {path}. Vacío: sin aviso.'], { multiline: true }),
  o('compaction_alert_notice', 'text', 'compaction in {in}', ['Alert text', 'Texto del aviso previo'], ['Can use {agent} {chat} {in} {percent}. Empty: no alert.', 'Admite {agent} {chat} {in} {percent}. Vacío: sin aviso.'], { multiline: true }),
];

const node = [
  o('node_name', 'text', null, ['Node name', 'Nombre del nodo'], ['Signs everything this node sends. Other settings and the other nodes depend on it.', 'Firma todo lo que envía este nodo. Otros ajustes y los demás nodos dependen de él.'], { confirm: true }),
  o('node_alias', 'list', null, ['Other names it answers to', 'Otros nombres a los que responde'], ['One per line.', 'Uno por línea.'], adv),
  o('user_name', 'text', null, ['Your name', 'Tu nombre'], ['Shown as <name>@<surface>.', 'Se muestra como <nombre>@<superficie>.'], personal),
  o('default_time_zone', 'timezone', null, ['Time zone', 'Zona horaria'], ['e.g. Europe/Madrid. Unset: the machine’s own.', 'p. ej. Europe/Madrid. Sin valor: la de la máquina.']),
  o('node_role', 'choice', null, ['Role on a shared account', 'Papel en una cuenta compartida'], ['With two nodes on one account. Unset: a single node.', 'Con dos nodos en una cuenta. Sin valor: un solo nodo.'], { choices: ['primary', 'secondary'], ...adv }),
  o('peer_nodes', 'list', null, ['Nodes sharing this account', 'Nodos que comparten la cuenta'], ['This one included, one per line.', 'Incluido este, uno por línea.'], adv),
  o('timelines_enabled', 'switch', false, ['Timelines', 'Líneas de tiempo'], ['Captures what happens for the timelines.', 'Guarda lo que ocurre para las líneas de tiempo.']),
  o('limbs.beeper.chat_map', 'switch', false, ['Keep a map of the chats', 'Guardar un mapa de los chats'], ['state/chat-map.json: each Beeper chat beside its WhatsApp id, phone and members, in case Beeper fails. Stays on this node.', 'state/chat-map.json: cada chat de Beeper con su id de WhatsApp, teléfono y miembros, por si falla Beeper. No sale de este nodo.'], adv),
  o('radio_quick_reply_string', 'text', 'rs', ['Read-aloud quick word', 'Palabra para leer en voz alta'], ['Sent quoting a message, the radio reads it. Empty: off.', 'Enviada citando un mensaje, la radio lo lee. Vacío: apagado.'], adv),
];

const updates = [
  o('auto_update.egpt', 'choice', 'auto-full', ['eGPT updates', 'Actualizaciones de eGPT'], ['auto-full: apply at a quiet moment. auto: the spine only. manual: just say so. none: do not look.', 'auto-full: aplicar en un momento tranquilo. auto: solo el spine. manual: solo avisar. none: no mirar.'], { choices: ['auto-full', 'auto', 'manual', 'none'] }),
  o('auto_update.ask_on_boot', 'switch', true, ['Say what is pending at start', 'Decir al arrancar qué está pendiente'], ['One line after “back up”.', 'Una línea tras «de vuelta».']),
  o('auto_restart_on_config_change', 'switch', false, ['Restart by itself after a change that needs it', 'Reiniciar solo tras un cambio que lo necesite'], ['Waits for running replies first.', 'Espera primero a las respuestas en curso.']),
  o('turn_timeout_ms', 'number', 0, ['Longest reply time', 'Tiempo máximo de una respuesta'], ['A turn longer than this is stopped. 0: no limit.', 'Un turno más largo se detiene. 0: sin límite.'], { ...ms, int: true, min: 0, ...adv }),
  o('liveness.every_ms', 'number', 15000, ['Update “Thinking…” every', 'Actualizar «Pensando…» cada'], ['The pulse of a running turn’s message.', 'El latido del mensaje de un turno en curso.'], { ...ms, int: true, min: 1 }),
  o('liveness.background_every_ms', 'number', 600000, ['Repeat background status every', 'Repetir el estado en segundo plano cada'], ['While nothing changes.', 'Mientras no cambie nada.'], { ...ms, int: true, min: 1 }),
  o('liveness.background_change_ms', 'number', 120000, ['Wait before reporting a change', 'Espera antes de contar un cambio'], ['Groups background changes into one post.', 'Junta los cambios en segundo plano en un mensaje.'], { ...ms, int: true, min: 1 }),
  o('lag_probe.threshold_ms', 'number', 10000, ['Report the node slow past', 'Avisar de lentitud a partir de'], ['Delay that posts one line to the log channel.', 'Retraso que publica una línea en el canal de registro.'], { ...ms, int: true, min: 1, ...adv }),
  o('lag_probe.every_ms', 'number', 5000, ['Check speed every', 'Comprobar la velocidad cada'], ['How often the delay is measured.', 'Cada cuánto se mide el retraso.'], { ...ms, int: true, min: 1, ...adv }),
];

const rate = (key, def, label, help, more = {}) => o(`loop_guard.outbound.${key}`, 'number', def, label, help, { int: true, ...cut, ...more });
const safety = [
  o('stop_phrase', 'text', 'EGPT STOP', ['Stop phrase', 'Frase de parada'], ['Sent by you in any chat, it stops the node. Empty: off.', 'Enviada por ti en cualquier chat, detiene el nodo. Vacío: apagada.'], cut),
  o('loop_guard.inbound.turns', 'number', 6, ['Bot turns before a chat pauses', 'Turnos de bots antes de pausar un chat'], ['-1 or 0: off.', '-1 o 0: apagado.'], { int: true, ...adv }),
  o('loop_guard.inbound.window', 'number', 2, ['…within', '…en un plazo de'], ['Minutes. -1 or 0: just count in a row.', 'Minutos. -1 o 0: contar seguidos.'], { unit: 'min', ...adv }),
  rate('messages', 18, ['Messages before the node stops', 'Mensajes antes de que el nodo se detenga'], ['Flood protection: past it the node STOPS until restarted by hand. 0: off.', 'Protección contra avalanchas: al pasarlo el nodo SE DETIENE hasta arrancarlo a mano. 0: apagado.']),
  rate('window_ms', 10000, ['…within', '…en un plazo de'], ['Window of the two counters above and below.', 'Ventana de los dos contadores.'], ms),
  rate('edits', 4000, ['Edits before the node stops', 'Ediciones antes de que el nodo se detenga'], ['0: off.', '0: apagado.']),
  rate('chat_messages', 5, ['Sustained messages per chat', 'Mensajes sostenidos por chat'], ['This many in two windows in a row pauses the chat. 0: off.', 'Tantos en dos ventanas seguidas pausan el chat. 0: apagado.']),
  rate('chat_window_ms', 3000, ['…window', '…ventana'], ['Window of the sustained rule.', 'Ventana de la regla de ritmo sostenido.'], ms),
  rate('chat_similar_count', 5, ['Near-identical messages per chat', 'Mensajes casi iguales por chat'], ['Pauses the chat. 0: off.', 'Pausa el chat. 0: apagado.']),
  rate('chat_similar_window_ms', 2000, ['…window', '…ventana'], ['Window of the near-identical rule.', 'Ventana de la regla de mensajes iguales.'], ms),
  rate('chat_similar_ratio', 0.85, ['How alike counts', 'Parecido que cuenta'], ['Share of words in common.', 'Fracción de palabras en común.'], { int: false }),
  rate('chat_burst_count', 10, ['Burst of messages per chat', 'Ráfaga de mensajes por chat'], ['Any content. Pauses the chat. 0: off.', 'De cualquier contenido. Pausa el chat. 0: apagado.']),
  rate('chat_burst_window_ms', 2000, ['…window', '…ventana'], ['Window of the burst rule.', 'Ventana de la regla de ráfaga.'], ms),
  o('media_flood.count', 'number', 5, ['Files in a burst that mute a sender', 'Archivos seguidos que silencian a alguien'], ['0: off. Keep yourself in the list below.', '0: apagado. Ponte en la lista de abajo.'], { int: true, ...cut }),
  o('media_flood.window_ms', 'number', 20000, ['…within', '…en un plazo de'], ['The burst window.', 'La ventana de la ráfaga.'], { ...ms, int: true, ...adv }),
  o('media_flood.cooldown_ms', 'number', 600000, ['Muted for', 'Silenciado durante'], ['Then unmuted by itself.', 'Después vuelve solo.'], { ...ms, int: true, ...adv }),
  o('media_flood.never_ban', 'list', [], ['Never muted', 'Nunca silenciados'], ['Sender ids or names.', 'Ids o nombres de remitentes.'], { ...personal, ...adv }),
];

const sessions = [
  o('warm.idle_ttl_ms', 'ttl', -1, ['Close an idle session after', 'Cerrar una sesión parada tras'], ['e.g. 30m, 2h. -1: never. 0: after each turn.', 'p. ej. 30m, 2h. -1: nunca. 0: tras cada turno.'], adv),
  o('warm.max', 'number', null, ['Most sessions kept open', 'Máximo de sesiones abiertas'], ['Unset: memory decides.', 'Sin valor: lo decide la memoria.'], { int: true, min: 1, ...adv }),
  o('background_agents.model', 'choice', 'sonnet', ['Model of helper agents', 'Modelo de los agentes ayudantes'], ['inherit: the same as the being.', 'inherit: el mismo del asistente.'], { choices: ['sonnet', 'opus', 'haiku', 'inherit'] }),
  o('background_agents.effort', 'choice', null, ['Effort of helper agents', 'Esfuerzo de los agentes ayudantes'], ['Unset: the CLI’s own default.', 'Sin valor: el propio del CLI.'], { choices: ['low', 'medium', 'high', 'xhigh', 'max'] }),
  o('ingest.ttl_ms', 'number', 600000, ['How long a question stays open', 'Cuánto queda abierta una pregunta'], ['For yes/no questions from the ingest box. 0: forever.', 'Para las preguntas sí/no del buzón de entrada. 0: siempre.'], { ...ms, int: true }),
  o('warm.idle_ttl', 'ttl', null, ['Close any conversation’s session after', 'Cerrar la sesión de cualquier conversación tras'], ['Beats the times by kind. Unset: none.', 'Manda sobre los tiempos por tipo. Sin valor: ninguno.'], adv),
  o('warm.keep', 'switch', false, ['Never close sessions', 'No cerrar nunca las sesiones'], ['Here it keeps every conversation. Meant for one conversation.', 'Aquí mantiene todas las conversaciones. Pensado para una sola.'], adv),
  ...['chatbox', 'conversation', 'sibling', 'resident', 'system'].map((k) => o(`warm.idle_ttl_by_class.${k}`, 'ttl', null, [`Idle time: ${k}`, `Tiempo parado: ${k}`], ['e.g. 30m, 2h, -1. Unset: the general one.', 'p. ej. 30m, 2h, -1. Sin valor: el general.'], adv)),
  o('ingest.show', 'switch', true, ['Show what arrives in the inbox', 'Mostrar lo que llega al buzón'], ['Posts each ingested item in its chat.', 'Publica en su chat cada cosa que entra.']),
  o('ingest.ask', 'text', 'received message, dispatch? reply yes / no', ['Inbox question', 'Pregunta del buzón'], ['Asked before an item reaches a being.', 'Se pregunta antes de que llegue a un asistente.']),
  o('ingest.auto', 'switch', false, ['Dispatch the inbox without asking', 'Repartir el buzón sin preguntar'], ['Whatever is dropped in the ingest box reaches a being at once.', 'Lo que se deje en el buzón llega a un asistente sin más.'], cut),
  o('sandbox_oauth_token', 'text', null, ['Claude token for sandboxed turns', 'Token de Claude para turnos aislados'], ['Unset: the token file in secrets.', 'Sin valor: el archivo de token en secrets.'], { ...secret, ...adv }),
];

const posts = [
  o('bridge_signature_open', 'text', null, ['Node line above a reply', 'Línea del nodo sobre una respuesta'], ['Says which node posted. Unset: nothing.', 'Dice qué nodo publicó. Sin valor: nada.'], { multiline: true }),
  o('bridge_signature_close', 'text', null, ['Node line below a reply', 'Línea del nodo bajo una respuesta'], ['The last line of what this node posts.', 'La última línea de lo que publica este nodo.'], { multiline: true }),
  o('agent_signature_open', 'text', null, ['Being line above a reply', 'Línea del asistente sobre una respuesta'], ['A being’s own setting wins.', 'El ajuste propio de un asistente manda.'], { multiline: true }),
  o('agent_signature_close', 'text', null, ['Being line below a reply', 'Línea del asistente bajo una respuesta'], ['A being’s own setting wins.', 'El ajuste propio de un asistente manda.'], { multiline: true }),
  o('group_title', 'text', '{group}-{name}', ['Title of a split group', 'Título del grupo de split'], ['Can use {group} {name}.', 'Admite {group} {name}.']),
  o('group_title_prefix', 'text', 'SI+', ['Prefix of side groups', 'Prefijo de los grupos aparte'], ['Empty: no prefix.', 'Vacío: sin prefijo.']),
  o('split.placeholder', 'text', '🍴🤖 ...', ['While splitting', 'Mientras se hace el split'], ['Posted while the fork is made. Can use {link}.', 'Se publica mientras se crea. Admite {link}.'], { multiline: true }),
  o('split.opener', 'text', '🍴 Fork of {group} — a diverging copy: same agents, its own thread from here. Reply /{handle} send to a message to copy it back to the original chat; /{handle} end to close.', ['First message of a split', 'Primer mensaje de un split'], ['Can use {group} {handle}.', 'Admite {group} {handle}.'], { multiline: true }),
  o('send.post_back_from', 'choice', 'primary', ['/send posts from', '/send publica desde'], ['primary: your account. secondary: the second one.', 'primary: tu cuenta. secondary: la segunda.'], { choices: ['primary', 'secondary'] }),
  o('send.origin', 'choice', 'auto', ['/send names the side group', '/send nombra el grupo de origen'], ['auto: unless the group is a discreet one.', 'auto: salvo en grupos discretos.'], { choices: ['auto', 'always', 'never'] }),
  o('send.origin_template', 'text', '↪ from {group}:\n', ['Prefix of a sent message', 'Prefijo de un mensaje enviado'], ['Can use {group}.', 'Admite {group}.'], { multiline: true }),
  o('msg', 'switch', true, ['Allow /msg', 'Permitir /msg'], ['A being or you can post into another chat.', 'Un asistente o tú podéis escribir en otro chat.']),
  o('msg_approval', 'switch', true, ['Ask before a being’s /msg', 'Preguntar antes del /msg de un asistente'], ['Off: beings post into other chats without asking you.', 'Apagado: los asistentes escriben en otros chats sin preguntarte.'], cut),
  o('aliases', 'pairs', null, ['Names in /status counters', 'Nombres en los contadores de /status'], ['One per line: sender id: name.', 'Una por línea: id del remitente: nombre.'], personal),
];

const sync = [
  o('sync.enabled', 'switch', false, ['Share folders with other nodes', 'Compartir carpetas con otros nodos'], ['Runs Syncthing. The node name must be in the list of nodes.', 'Ejecuta Syncthing. El nombre del nodo debe estar en la lista.'], adv),
  o('sync.nodes', 'pairs', null, ['Nodes and their Syncthing ids', 'Nodos y sus ids de Syncthing'], ['One per line: name: device id (empty until known).', 'Uno por línea: nombre: id de dispositivo (vacío si no se sabe).'], { nullable: true, ...cut }),
  o('sync.addresses', 'pairs', null, ['Where to dial a node', 'Dónde llamar a un nodo'], ['name: tcp://host:22000, one per line.', 'nombre: tcp://equipo:22000, uno por línea.'], adv),
  o('sync.chats', 'list', null, ['Chats shared', 'Chats compartidos'], ['surface/folder, surface, or all; one per line.', 'surface/carpeta, surface o all; uno por línea.'], { word: 'all', ...cut }),
  o('sync.knowledge', 'switch', true, ['Share handoffs, memory and secrets', 'Compartir relevos, memoria y secretos'], ['Off: they stay on this node.', 'Apagado: se quedan en este nodo.'], adv),
  o('sync.notes', 'switch', true, ['Share the app’s notes', 'Compartir las notas de la app'], ['Both ways between the nodes.', 'En los dos sentidos entre nodos.']),
  o('sync.addressed', 'switch', false, ['Send items addressed to a node', 'Enviar cosas dirigidas a un nodo'], ['Every node must run this first.', 'Todos los nodos deben ejecutar antes esta versión.'], adv),
  o('sync.content', 'choice', 'all', ['What is shared', 'Qué se comparte'], ['all, text (no media), or transcripts only.', 'all (todo), text (sin archivos) o solo transcripts.'], { choices: ['all', 'text', 'transcripts'] }),
  o('sync.min_disk_free_gb', 'number', 5, ['Stop below this free disk', 'Parar con menos disco libre que'], ['In GB.', 'En GB.'], { unit: 'GB', min: 0, ...adv }),
  o('sync.knowledge_interval_min', 'number', 15, ['Publish knowledge every', 'Publicar el conocimiento cada'], ['In minutes.', 'En minutos.'], { unit: 'min', min: 0, ...adv }),
  o('sync.knowledge_max_file_mb', 'number', 1, ['Largest file published', 'Archivo más grande que se publica'], ['In MB.', 'En MB.'], { unit: 'MB', min: 0, ...adv }),
  o('dir_sync.enabled', 'switch', false, ['Run commands when folders change', 'Ejecutar órdenes al cambiar carpetas'], ['The dir-sync script reads this; restart the script after a change.', 'Lo lee el script dir-sync; reinícialo tras un cambio.'], { ...outside, ...adv }),
  o('dir_sync.fallback_timer.enabled', 'switch', false, ['Also run on a timer', 'Ejecutar también por reloj'], ['For changes the watcher cannot see.', 'Para cambios que no se detectan.'], { ...outside, ...adv }),
  o('dir_sync.fallback_timer.minutes', 'number', 30, ['Timer interval', 'Intervalo del reloj'], ['In minutes.', 'En minutos.'], { unit: 'min', int: true, min: 1, ...outside, ...adv }),
  o('dir_sync.exec', 'text', null, ['Run the commands through', 'Ejecutar las órdenes a través de'], ['e.g. a docker exec prefix. Empty: here.', 'p. ej. un prefijo docker exec. Vacío: aquí.'], { ...outside, ...cut }),
  o('dir_sync.path_map.from', 'text', null, ['Container path', 'Ruta en el contenedor'], ['Watched at the host path below.', 'Se vigila en la ruta del host de abajo.'], { ...outside, ...adv }),
  o('dir_sync.path_map.to', 'text', null, ['Host path', 'Ruta en el host'], ['Where that container path really is.', 'Dónde está de verdad esa ruta.'], { ...outside, ...adv }),
];

const machine = [
  o('wake_up.enabled', 'switch', true, ['Wake the machine to work', 'Despertar la máquina para trabajar'], ['Re-run setup/register-wake-duty-task.ps1 after a change.', 'Vuelve a ejecutar setup/register-wake-duty-task.ps1 tras un cambio.'], outside),
  o('wake_up.frequency_minutes', 'number', 30, ['Wake every', 'Despertar cada'], ['Minutes. Re-run the registrar after a change.', 'Minutos. Vuelve a registrar la tarea tras un cambio.'], { unit: 'min', int: true, min: 1, ...outside }),
  o('ear_probe.every', 'frequency', '30m', ['Test the ear every', 'Probar el oído cada'], ['Sends a test message through Telegram. 0: off.', 'Envía un mensaje de prueba por Telegram. 0: apagado.']),
  o('ear_probe.timeout', 'frequency', '45s', ['Call it deaf after', 'Darlo por sordo tras'], ['How long the test message may take.', 'Cuánto puede tardar el mensaje de prueba.'], adv),
  o('ear_probe.telegram.token', 'text', null, ['Probe bot token', 'Token del bot de prueba'], ['A Telegram bot token. Unset: no probe.', 'Un token de bot de Telegram. Sin valor: sin prueba.'], { ...secret, ...adv }),
  o('ear_probe.telegram.chat_id', 'text', null, ['Probe chat id', 'Id del chat de prueba'], ['A Telegram chat that Beeper bridges.', 'Un chat de Telegram que Beeper enlaza.'], adv),
  o('chrome.bin', 'text', null, ['Chrome program', 'Programa de Chrome'], ['Unset: the usual place.', 'Sin valor: el sitio habitual.'], cut),
  o('chrome.profile_dir', 'text', null, ['Profile the beings use', 'Perfil que usan los asistentes'], ['A signed-in Chrome profile folder.', 'Carpeta de un perfil de Chrome con sesión iniciada.'], cut),
  o('chrome.idle_minutes', 'number', 30, ['Close a screen link after', 'Cerrar un enlace de pantalla tras'], ['Minutes without use. 0 or keep: never.', 'Minutos sin uso. 0 o keep: nunca.'], { unit: 'min', min: 0, word: 'keep' }),
  o('chrome.close_idle_minutes', 'number', 0, ['Close an idle browser after', 'Cerrar un navegador parado tras'], ['Minutes. 0: never.', 'Minutos. 0: nunca.'], { unit: 'min', min: 0 }),
  o('chrome.launch_estimate_mb', 'number', 500, ['Memory one browser needs', 'Memoria que necesita un navegador'], ['Used before opening one.', 'Se usa antes de abrir uno.'], { unit: 'MB', int: true, min: 1, ...adv }),
  o('chrome.memory_margin_mb', 'number', 1024, ['Memory to leave free', 'Memoria que dejar libre'], ['Below it, the idlest browser closes first.', 'Por debajo se cierra antes el navegador más parado.'], { unit: 'MB', int: true, min: 1, ...adv }),
  o('radio_blocked_senders', 'list', [], ['Blocked from the radio', 'Bloqueados en la radio'], ['Sender ids.', 'Ids de remitentes.'], personal),
];

const accounts = [
  o('limbs.beeper.use', 'text', null, ['Account the beings post from', 'Cuenta desde la que publican los asistentes'], ['A connection name below. Unset: secondary, then primary.', 'Un nombre de conexión de abajo. Sin valor: secondary y después primary.'], { confirm: true }),
  ...['windows', 'linux', 'mac'].map((os) => o(`limbs.beeper.auto_update.${os}.method`, 'choice', 'auto', [`Beeper updates on ${os}`, `Actualizaciones de Beeper en ${os}`], ['auto: installs at a quiet moment. manual: only says so. none: does not look.', 'auto: instala en un momento tranquilo. manual: solo avisa. none: no mira.'], { choices: ['auto', 'manual', 'none'], ...adv })),
  o('beeper.use', 'text', null, ['Default account (old place)', 'Cuenta por defecto (sitio antiguo)'], ['Ignored while limbs.beeper is set.', 'Se ignora mientras exista limbs.beeper.'], { confirm: true, ...present, ...adv }),
  o('beeper_token', 'text', null, ['Beeper token (old key)', 'Token de Beeper (clave antigua)'], ['Used by a connection with none of its own.', 'Lo usa una conexión que no tenga el suyo.'], { ...secret, ...present, ...adv }),
  ...[['telegram', 'Telegram'], ['signal', 'Signal'], ['whatsapp', 'WhatsApp']].flatMap(([k, name]) => [
    o(`${k}.chat_id`, 'text', null, [`${name}: command chat (old key)`, `${name}: chat de órdenes (clave antigua)`], ['Now networks, in “Who may use this node”.', 'Ahora es networks, en «Quién puede usar este nodo».'], { confirm: true, ...present, ...adv }),
    o(`${k}.allowed_users`, 'list', null, [`${name}: who may command (old key)`, `${name}: quién puede mandar (clave antigua)`], ['Sender ids, one per line. Now networks.', 'Ids de remitentes, uno por línea. Ahora es networks.'], { ...personal, confirm: true, ...present, ...adv }),
  ]),
  o('whatsapp.user_name', 'text', null, ['Your name on Beeper (old key)', 'Tu nombre en Beeper (clave antigua)'], ['Wins over “Your name”.', 'Manda sobre «Tu nombre».'], { ...personal, ...present, ...adv }),
  o('whatsapp.beeper_token', 'text', null, ['Beeper token (oldest key)', 'Token de Beeper (clave más antigua)'], ['Used by a connection with none of its own.', 'Lo usa una conexión que no tenga el suyo.'], { ...secret, ...present, ...adv }),
  o('whatsapp.auto_e_default', 'choice', null, ['Default reply mode (old key)', 'Modo de respuesta por defecto (clave antigua)'], ['Replaced by the dispatch setting.', 'Sustituido por el ajuste de reparto.'], { choices: ['on', 'auto', 'mute', 'mention-direct', 'mention', 'accum', 'off'], confirm: true, ...present, ...adv }),
  o('whatsapp.auto_e_paused', 'switch', false, ['Pause all replies (old key)', 'Pausar todas las respuestas (clave antigua)'], ['Replaced by the dispatch setting.', 'Sustituido por el ajuste de reparto.'], { confirm: true, ...present, ...adv }),
  o('whatsapp.media.download', 'choice', 'all', ['Files saved from chats', 'Archivos que se guardan de los chats'], ['all, only images and documents, or off.', 'all (todo), solo imágenes y documentos, u off (nada).'], { choices: ['all', 'images_docs', 'off'], ...adv }),
  o('whatsapp.media.audio_transcribe.command', 'text', null, ['whisper program (old key)', 'Programa whisper (clave antigua)'], ['Used when nothing newer names one.', 'Se usa cuando nada más nuevo define uno.'], { ...cut, ...present }),
  o('whatsapp.media.audio_transcribe.model_path', 'text', null, ['Whisper model (old key)', 'Modelo whisper (clave antigua)'], ['Replaced by the local model file.', 'Sustituido por el archivo del modelo local.'], { ...present, ...adv }),
];

const people = [
  o('conversation_defaults.allowed_users', 'list', null, ['Owners of this node', 'Dueños de este nodo'], ['Sender ids that command the node and wake every being. One per line.', 'Ids de remitentes que mandan en el nodo y despiertan a todos los asistentes. Uno por línea.'], { ...personal, confirm: true }),
  o('allowed_paths', 'pairs', null, ['Folders every being may also use', 'Carpetas que también pueden usar todos los asistentes'], ['One per line: folder: (empty: full access).', 'Una por línea: carpeta: (vacío: acceso total).'], { nullable: true, ...cut }),
  o('privileged_browser', 'switch', false, ['Unfiltered browser for boxed beings', 'Navegador sin filtro para asistentes aislados'], ['On here, it applies to EVERY conversation.', 'Encendido aquí, vale para TODAS las conversaciones.'], cut),
  o('agents_list.every_ms', 'number', 60000, ['Public /agents list at most every', 'Lista pública de /agents como máximo cada'], ['Per chat.', 'Por chat.'], { ...ms, int: true, min: 0, ...adv }),
  o('agents_list.ban_after', 'number', 5, ['Ignored /agents calls that mute', 'Llamadas a /agents ignoradas que silencian'], ['0: never.', '0: nunca.'], { int: true, min: 0, ...adv }),
  o('agents_list.ban_window_ms', 'number', 600000, ['…within', '…en un plazo de'], ['The window of that count.', 'La ventana de esa cuenta.'], { ...ms, int: true, min: 0, ...adv }),
];

const web = [
  o('limbs.app.port', 'number', null, ['App port', 'Puerto de la app'], ['Unset: the app is not served.', 'Sin valor: la app no se sirve.'], { int: true, min: 1, max: 65535 }),
  o('limbs.app.bind', 'text', '127.0.0.1', ['App listen address', 'Dirección de escucha de la app'], ['127.0.0.1: this machine only, with HTTPS in front.', '127.0.0.1: solo esta máquina, con HTTPS delante.'], adv),
  o('limbs.app.public_url', 'text', null, ['App public address', 'Dirección pública de la app'], ['e.g. https://node.example.org', 'p. ej. https://node.example.org']),
  o('limbs.app.operator_name', 'text', null, ['Name on your app messages', 'Nombre en tus mensajes de la app'], ['Unset: operator.', 'Sin valor: operator.']),
  o('limbs.app.operator_emoji', 'text', null, ['Your emoji in Telegram groups', 'Tu emoji en los grupos de Telegram'], ['Your app lines open with “[ <emoji> <name> ]”. Unset: “🤖 <name>:”.', 'Tus líneas de la app empiezan con «[ <emoji> <nombre> ]». Sin valor: «🤖 <nombre>:».']),
  o('limbs.app.apk_dir', 'text', null, ['Folder of app updates', 'Carpeta de actualizaciones de la app'], ['Holds latest.json and the APK.', 'Contiene latest.json y el APK.'], adv),
  o('limbs.app.phone.beings', 'list', null, ['Beings that may ask your phone', 'Asistentes que pueden preguntar al teléfono'], ['One per line.', 'Uno por línea.']),
  o('limbs.app.phone.control', 'list', null, ['Beings that may operate your phone', 'Asistentes que pueden manejar el teléfono'], ['They must be in the list above too.', 'Deben estar también en la lista de arriba.']),
  o('limbs.app.links.details', 'switch', false, ['Details under saved links', 'Detalles bajo los enlaces guardados'], ['Set it on one node only.', 'Enciéndelo en un solo nodo.'], adv),
  o('limbs.app.rate.messages', 'number', null, ['Messages a guest may send', 'Mensajes que puede enviar un invitado'], ['Per window.', 'Por ventana.'], { int: true, min: 1, ...adv }),
  o('limbs.app.rate.minutes', 'number', null, ['…within', '…en un plazo de'], ['Minutes.', 'Minutos.'], { unit: 'min', int: true, min: 1, ...adv }),
  o('limbs.app.rate.turns_per_identity_per_hour', 'number', null, ['Guest lines per hour', 'Líneas de un invitado por hora'], ['Unset: no limit.', 'Sin valor: sin límite.'], { int: true, min: 0, ...adv }),
  o('limbs.app.front_door.caddy.domain', 'text', null, ['HTTPS domain', 'Dominio HTTPS'], ['Set: the node keeps a Caddy in front of the app.', 'Con valor: el nodo mantiene un Caddy delante de la app.'], adv),
  o('limbs.app.front_door.caddy.port', 'number', 443, ['HTTPS port', 'Puerto HTTPS'], ['Of that Caddy.', 'El de ese Caddy.'], { int: true, min: 1, max: 65535, ...adv }),
  o('limbs.app.front_door.caddy.email', 'text', null, ['Certificate account email', 'Correo de la cuenta de certificados'], ['Optional.', 'Opcional.'], { ...personal, ...adv }),
  o('limbs.app.front_door.caddy.bin', 'text', null, ['Caddy program', 'Programa Caddy'], ['An absolute path. Unset: fetched by the node.', 'Ruta absoluta. Sin valor: lo descarga el nodo.'], adv),
  o('limbs.app.front_door.caddy.download_domain', 'text', null, ['Domain for downloads', 'Dominio de descargas'], ['Optional.', 'Opcional.'], adv),
  o('limbs.app.front_door.caddy.dns.route53.hosted_zone_id', 'text', null, ['Route 53 zone', 'Zona de Route 53'], ['Certificates by DNS. Needs a Caddy with that module.', 'Certificados por DNS. Necesita un Caddy con ese módulo.'], adv),
  o('limbs.http.port', 'number', null, ['Web chat port', 'Puerto del chat web'], ['Unset: no web chat.', 'Sin valor: sin chat web.'], { int: true, min: 1, max: 65535 }),
  o('limbs.http.bind', 'text', '127.0.0.1', ['Web chat listen address', 'Dirección de escucha del chat web'], ['The website’s server proxies to it.', 'El servidor del sitio web hace de intermediario.'], cut),
  o('limbs.http.path', 'text', '/chat', ['Web chat path', 'Ruta del chat web'], ['In the address.', 'En la dirección.'], adv),
  o('limbs.http.trust_proxy', 'switch', false, ['Trust the proxy’s visitor address', 'Confiar en la dirección que da el proxy'], ['Only behind a proxy of yours.', 'Solo detrás de un proxy propio.'], cut),
  o('limbs.http.public_url', 'text', null, ['Site public address', 'Dirección pública del sitio'], ['e.g. https://example.org', 'p. ej. https://example.org'], adv),
  o('limbs.http.chatboxes', 'list', null, ['Chatbox blocks', 'Bloques de chat web'], ['Names of top-level blocks of the file, one per line.', 'Nombres de bloques de primer nivel del archivo, uno por línea.'], adv),
  o('limbs.http.ui', 'list', null, ['Default chatbox look folders', 'Carpetas de aspecto por defecto'], ['One per line.', 'Una por línea.'], adv),
  o('limbs.http.ayde.on', 'switch', false, ['Team browser (/ayde)', 'Explorador del equipo (/ayde)'], ['Read-only view of the node’s folder for logged-in users.', 'Vista de solo lectura de la carpeta del nodo para usuarios con acceso.'], cut),
  o('limbs.http.ayde.path', 'text', '/ayde', ['Its path', 'Su ruta'], ['In the address.', 'En la dirección.'], adv),
  o('limbs.http.ayde.public_max_level', 'choice', 'team', ['Highest level from outside', 'Nivel máximo desde fuera'], ['Through the proxy.', 'A través del proxy.'], { choices: ['team', 'devs', 'admin', 'root'], ...cut }),
  o('limbs.http.ayde.scope', 'list', null, ['Conversations the team sees', 'Conversaciones que ve el equipo'], ['Chat ids, one per line.', 'Ids de chats, uno por línea.'], cut),
  o('shell.token', 'text', null, ['Console secret', 'Secreto de la consola'], ['32 or more random characters. Without it the console is not served.', '32 o más caracteres al azar. Sin él no se sirve la consola.'], secret),
  o('shell.port', 'number', 23475, ['Console port', 'Puerto de la consola'], ['Used by the editor and by beings.', 'Lo usan el editor y los asistentes.'], { int: true, min: 1, max: 65535, ...adv }),
  o('shell.being_native_websocket', 'switch', true, ['Beings use Node’s own WebSocket', 'Los asistentes usan el WebSocket de Node'], ['Off: the ws package.', 'Apagado: el paquete ws.'], adv),
  o('peer_spine.console_port', 'number', null, ['Second account: its console port', 'Segunda cuenta: su puerto de consola'], ['The other spine on this machine.', 'El otro spine de esta máquina.'], { int: true, min: 1, max: 65535, ...adv }),
  o('peer_spine.console_token', 'text', null, ['Second account: its console secret', 'Segunda cuenta: su secreto de consola'], ['That node’s console secret.', 'El secreto de consola de ese nodo.'], { ...secret, ...adv }),
  o('peer_spine.accounts', 'list', null, ['Phone numbers of both accounts', 'Teléfonos de las dos cuentas'], ['One per line, the same on both nodes.', 'Uno por línea, iguales en los dos nodos.'], { ...personal, ...adv }),
  o('mesh.timeout_ms', 'number', 60000, ['Wait for another node’s being', 'Espera a un asistente de otro nodo'], ['Then it says it did not answer.', 'Después avisa que no contestó.'], { ...ms, int: true, min: 1, ...adv }),
  o('brains.identity', 'text', './e_identity.md', ['Default identity file', 'Archivo de identidad por defecto'], ['A path, or off.', 'Una ruta, u off.'], adv),
];

const schedules = [
  o('outbox_targets', 'pairs', null, ['Where outboxes may be drained', 'Destinos de las bandejas de salida'], ['One per line: name: folder, or rclone:remote:path.', 'Una por línea: nombre: carpeta, o rclone:remoto:ruta.'], cut),
  o('rclone.bin', 'text', null, ['rclone program', 'Programa rclone'], ['Unset: rclone on the PATH.', 'Sin valor: rclone del PATH.'], cut),
  o('rclone.config', 'text', null, ['rclone settings file', 'Archivo de ajustes de rclone'], ['Unset: rclone’s own.', 'Sin valor: el propio de rclone.'], adv),
  o('global_read_paths', 'mounts', null, ['Folders every boxed being reads', 'Carpetas que leen todos los asistentes aislados'], ['One per line: name: path. Run the provisioner after a change.', 'Una por línea: nombre: ruta. Ejecuta el aprovisionador tras un cambio.'], cut),
];

const services = [
  o('book.ics_url', 'text', null, ['Calendar’s secret address', 'Dirección secreta del calendario'], ['The iCal address the bookings are checked against.', 'La dirección iCal con la que se comprueban las reservas.'], secret),
  o('book.calendar_email', 'text', null, ['Calendar’s email', 'Correo del calendario'], ['Every invitation goes to it.', 'Todas las invitaciones van a él.'], personal),
  o('book.timezone', 'timezone', 'America/Caracas', ['Booking time zone', 'Zona horaria de las reservas'], ['e.g. Europe/Madrid.', 'p. ej. Europe/Madrid.']),
  o('book.duration_minutes', 'number', 30, ['Meeting length', 'Duración de la reunión'], ['Minutes.', 'Minutos.'], { unit: 'min', int: true, min: 1 }),
  o('book.working_hours.days', 'list', ['mon', 'tue', 'wed', 'thu', 'fri'], ['Working days', 'Días laborables'], ['mon, tue… one per line.', 'mon, tue… uno por línea.'], adv),
  o('book.working_hours.start', 'text', '08:00', ['Day starts', 'Inicio de la jornada'], ['HH:MM', 'HH:MM'], adv),
  o('book.working_hours.end', 'text', '17:00', ['Day ends', 'Fin de la jornada'], ['HH:MM', 'HH:MM'], adv),
  o('email.from', 'text', null, ['Email sender', 'Remitente del correo'], ['A sender verified in Amazon SES.', 'Un remitente verificado en Amazon SES.']),
  o('email.to', 'list', null, ['Email recipients', 'Destinatarios del correo'], ['One per line.', 'Uno por línea.'], personal),
  o('email.subject_prefix', 'text', '[eGPT]', ['Subject prefix', 'Prefijo del asunto'], ['Before the chat’s name.', 'Antes del nombre del chat.']),
  o('email.region', 'text', 'us-east-1', ['SES region', 'Región de SES'], ['e.g. us-east-1.', 'p. ej. us-east-1.'], adv),
  o('email.aws_access_key_id', 'text', null, ['AWS key id', 'Id de clave de AWS'], ['Allowed to send email only.', 'Con permiso solo para enviar correo.'], { ...secret, ...adv }),
  o('email.aws_secret_access_key', 'text', null, ['AWS secret key', 'Clave secreta de AWS'], ['Its secret.', 'Su secreto.'], { ...secret, ...adv }),
  o('email.credentials_file', 'text', null, ['AWS credentials file', 'Archivo de credenciales de AWS'], ['A path, instead of the two keys.', 'Una ruta, en lugar de las dos claves.'], { ...secret, ...adv }),
  o('login.chrome_profile_path', 'text', null, ['Profile with saved passwords', 'Perfil con contraseñas guardadas'], ['Unset: the profile the beings use.', 'Sin valor: el perfil que usan los asistentes.'], cut),
  o('login.otp_sources', 'list', ['gmail', 'google_voice'], ['Where one-time codes are read', 'Dónde se leen los códigos de un solo uso'], ['gmail, google_voice: in order, one per line.', 'gmail, google_voice: en orden, uno por línea.'], adv),
  o('login.captcha_channel', 'text', 'admin_channel', ['Captcha notices go to', 'Los avisos de captcha van a'], ['The setting naming the channel.', 'El ajuste que nombra el canal.'], adv),
];

const GROUPED = { voice, thinking, replies, messages, compaction, node, updates, safety, sessions, posts, sync, machine, accounts, people, web, schedules, services };
export const OPTIONS = Object.entries(GROUPED).flatMap(([group, list]) => list.map((x) => ({ group, ...x })));

// ── NAMED MAPS: entries whose names are the operator's own (LISTS). A field's path is relative to its entry
// (`agents.*.name` is the field `name` of the list at `agents`); its `when(entry, name)` says where it applies, and its
// `choices(config, entry)` may read the entry. Engines sit inside a profile and take their fields from `type`.
const isBlock = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const enginesOf = (skip) => (entry) => Object.entries(entry ?? {}).filter(([k, v]) => !skip.includes(k) && isBlock(v)).map(([k]) => k);
const engineList = (path, def, label, help, skip, more = {}) => o(path, 'picks', def, label, help, { choices: (cfg, entry) => enginesOf(skip)(entry), ...more });
const connectFields = (timeout) => [
  o('endpoint', 'text', null, ['Server address', 'Dirección del servidor'], ['e.g. http://192.0.2.5:23390', 'p. ej. http://192.0.2.5:23390']),
  o('token', 'text', null, ['Shared secret', 'Secreto compartido'], ['The same on both machines.', 'El mismo en las dos máquinas.'], secret),
  o('connect_timeout_ms', 'number', 3000, ['Give up connecting after', 'Dejar de conectar tras'], ['How fast a dead server is skipped.', 'Lo rápido que se salta un servidor caído.'], { ...ms, int: true, min: 1 }),
  o('timeout_ms', 'number', timeout, ['Wait for the answer', 'Esperar la respuesta'], ['The longest it may stay silent.', 'El tiempo máximo que puede estar callado.'], { ...ms, int: true, min: 1 }),
  o('cooldown_ms', 'number', 30000, ['Skip after a failure for', 'Saltar tras un fallo durante'], ['Before it is tried again.', 'Antes de probarlo otra vez.'], { ...ms, int: true, min: 0 }),
];
const language = () => o('language', 'text', null, ['Spoken language', 'Idioma hablado'], ['Two-letter code, e.g. es.', 'Código de dos letras, p. ej. es.']);
const audioCtx = () => o('audio_ctx', 'choice', null, ['Shorter window for short notes', 'Ventana corta para notas cortas'], ['auto: faster on short notes. Unset: the full window.', 'auto: más rápido en notas cortas. Sin valor: la ventana completa.'], { choices: ['auto'] });
const antiRepetition = () => o('anti_repetition', 'switch', true, ['Stop repeated phrases', 'Evitar frases repetidas'], ['Passes the flags against loops.', 'Pasa las opciones contra bucles.']);
const extraArgs = () => o('extra_args', 'list', null, ['Extra arguments', 'Argumentos extra'], ['One per line.', 'Uno por línea.'], cut);
const program = (def, label) => o('command', 'text', def, label, ['The program this node runs.', 'El programa que ejecuta este nodo.'], cut);
const decodeBudget = () => o('timeout_ms', 'number', 120000, ['Longest decode', 'Decodificación máxima'], ['Per request.', 'Por petición.'], { ...ms, int: true, min: 1 });

const TRANSCRIPTION_ENGINES = {
  'whisper-server-remote': connectFields(120000),
  'whisper-server-local': [
    program(null, ['whisper-server program', 'Programa whisper-server']),
    o('model', 'text', null, ['Model file', 'Archivo del modelo'], ['The model it loads.', 'El modelo que carga.']),
    o('host', 'text', '127.0.0.1', ['Listen address', 'Dirección de escucha'], ['Where it listens.', 'Dónde escucha.']),
    o('port', 'number', 8089, ['Port', 'Puerto'], ['Its port.', 'Su puerto.'], { int: true, min: 1, max: 65535 }),
    language(), audioCtx(), antiRepetition(), extraArgs(), decodeBudget(),
  ],
  'whisper-server-ecs': [
    o('cluster', 'text', null, ['ECS cluster', 'Clúster ECS'], ['Where the service runs.', 'Donde corre el servicio.']),
    o('service', 'text', null, ['ECS service', 'Servicio ECS'], ['The service woken for a note.', 'El servicio que se despierta con una nota.']),
    o('region', 'text', null, ['AWS region', 'Región AWS'], ['e.g. us-east-1.', 'p. ej. us-east-1.']),
    o('credentials', 'text', null, ['Name of the credentials file', 'Nombre del archivo de credenciales'], ['A file in secrets: key id, then secret.', 'Un archivo en secrets: id de clave y secreto.'], cut),
    o('port', 'number', 8089, ['Port', 'Puerto'], ['Of whisper-server in the task.', 'El de whisper-server en la tarea.'], { int: true, min: 1, max: 65535 }),
    o('wake_timeout_ms', 'number', 240000, ['Wait for it to wake', 'Esperar a que despierte'], ['Then the next engine.', 'Después, el siguiente motor.'], { ...ms, int: true, min: 1 }),
    o('idle_stop_ms', 'number', 1200000, ['Stop after idle for', 'Apagar tras estar parado'], ['No notes for this long: it sleeps.', 'Sin notas este tiempo: se apaga.'], { ...ms, int: true, min: 1 }),
    o('cooldown_ms', 'number', 600000, ['Skip after a failed wake for', 'Saltar tras un fallo al despertar'], ['Only a quick check meanwhile.', 'Mientras, solo una comprobación rápida.'], { ...ms, int: true, min: 0 }),
    o('poll_ms', 'number', 5000, ['Check while waking every', 'Comprobar al despertar cada'], ['How often the task is looked at.', 'Cada cuánto se mira la tarea.'], { ...ms, int: true, min: 1 }),
    o('connect_timeout_ms', 'number', 3000, ['Readiness probe', 'Sondeo de disponibilidad'], ['How long it may take to answer.', 'Cuánto puede tardar en responder.'], { ...ms, int: true, min: 1 }),
    decodeBudget(), language(), audioCtx(),
  ],
  synced: [
    o('from', 'text', null, ['Node to read from', 'Nodo del que leer'], ['That node’s transcript of the same note.', 'La transcripción de ese nodo de la misma nota.']),
    o('wait_s', 'number', 120, ['Wait for it', 'Esperarla'], ['Seconds, then the next engine.', 'Segundos; después, el siguiente motor.'], { unit: 's', min: 0 }),
    o('poll_ms', 'number', 2000, ['Check every', 'Comprobar cada'], ['How often the file is looked at.', 'Cada cuánto se mira el archivo.'], { ...ms, int: true, min: 1 }),
    o('ask', 'switch', false, ['Ask that node', 'Preguntar a ese nodo'], ['Sends it the audio through the shared knowledge folder.', 'Le envía el audio por la carpeta compartida.']),
    o('keep_h', 'number', 168, ['Keep a request for', 'Guardar una petición durante'], ['Hours.', 'Horas.'], { unit: 'h', min: 1 }),
  ],
  'whisper-cli': [
    program('whisper-cli', ['whisper program', 'Programa whisper']),
    o('model_path', 'text', null, ['Model file', 'Archivo del modelo'], ['Needed to transcribe.', 'Necesario para transcribir.']),
    language(),
    o('ffmpeg_command', 'text', 'ffmpeg', ['ffmpeg program', 'Programa ffmpeg'], ['Converts the audio first.', 'Convierte antes el audio.'], cut),
    audioCtx(), antiRepetition(), extraArgs(),
  ],
};
const PROFILE_NOT = ['fallback_order', 'answer_with'];

// What an agent's fields apply to.
const local = (a, name) => isLocalAgent(name, a);
const inline = (a, name) => local(a, name) && isBlock(a.configuration);
const named = (a, name) => local(a, name) && !isBlock(a.configuration);
const relay = (a, name) => !local(a, name);
const forLocal = { when: local }, forInline = { when: inline };
const who = { ...cut, ...forLocal };
const cd = (key, type, def, label, help, more) => o(`conversation_defaults.${key}`, type, def, label, help, more);
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const AGENT_FIELDS = [
  o('name', 'text', null, ['Name', 'Nombre'], ['Stamped on its replies. Unset: none.', 'Se pone en sus respuestas. Sin valor: ninguno.'], forLocal),
  o('body_emoji', 'text', '🐶', ['Emoji', 'Emoji'], ['Opens its replies.', 'Encabeza sus respuestas.'], forLocal),
  o('mode', 'choice', null, ['Reply mode', 'Modo de respuesta'], ['Unset: the node’s default. “on” and “auto” answer every line everywhere.', 'Sin valor: el del nodo. «on» y «auto» contestan a todo en todas partes.'], { choices: AUTO_MODES, confirm: true }),
  o('configuration.model', 'text', 'sonnet', ['Model', 'Modelo'], ['e.g. haiku, sonnet, opus.', 'p. ej. haiku, sonnet, opus.'], forInline),
  o('configuration.type', 'text', null, ['Engine', 'Motor'], ['e.g. ccode.', 'p. ej. ccode.'], { ...cut, ...forInline }),
  o('configuration.personality', 'text', null, ['Personality (engine block)', 'Personalidad (bloque del motor)'], ['Name of its identity file.', 'Nombre de su archivo de identidad.'], forInline),
  o('configuration.verbose_thinking', 'choice', null, ['Show its thinking (engine block)', 'Mostrar su razonamiento (bloque del motor)'], ['text: without the tool lines.', 'text: sin las líneas de herramientas.'], { choices: [false, true, 'text'], ...names(['Off', 'On', 'Text'], ['No', 'Sí', 'Texto']), ...forInline }),
  o('configuration.effort', 'choice', 'high', ['Effort', 'Esfuerzo'], ['How hard it thinks.', 'Cuánto se esfuerza.'], { choices: EFFORTS, ...forInline }),
  o('personality', 'text', null, ['Personality', 'Personalidad'], ['Name of its identity file. Unset: the one of its configuration, else egpt.', 'Nombre de su archivo de identidad. Sin valor: el de su configuración, o egpt.'], forLocal),
  cd('verbose_thinking', 'choice', null, ['Show its thinking', 'Mostrar su razonamiento'], ['Above its answers. text: without the tool lines.', 'Sobre sus respuestas. text: sin las líneas de herramientas.'], { choices: [false, true, 'text'], ...names(['Off', 'On', 'Text'], ['No', 'Sí', 'Texto']), ...forLocal }),
  o('voice_handles', 'list', null, ['Spoken names', 'Nombres hablados'], ['Wake it from a voice note. One per line.', 'Lo despiertan desde una nota de voz. Uno por línea.'], forLocal),
  o('heartbeats', 'switch', true, ['Heartbeats where it is the owner', 'Latidos donde es el responsable'], ['Off: those chats load none.', 'Apagado: esos chats no cargan ninguno.'], forLocal),
  o('agent_signature_open', 'text', null, ['Line above its replies', 'Línea sobre sus respuestas'], ['Unset: the node’s.', 'Sin valor: la del nodo.'], { multiline: true, ...forLocal }),
  o('agent_signature_close', 'text', null, ['Line below its replies', 'Línea bajo sus respuestas'], ['Unset: the node’s.', 'Sin valor: la del nodo.'], { multiline: true, ...forLocal }),
  o('background_agents.model', 'choice', null, ['Model of its helpers', 'Modelo de sus ayudantes'], ['Unset: the node’s.', 'Sin valor: el del nodo.'], { choices: ['sonnet', 'opus', 'haiku', 'inherit'], ...forLocal }),
  o('background_agents.effort', 'choice', null, ['Effort of its helpers', 'Esfuerzo de sus ayudantes'], ['Unset: the node’s.', 'Sin valor: el del nodo.'], { choices: EFFORTS, ...forLocal }),
  // ── who may command it, and what it may touch ──
  cd('allowed_users', 'list', null, ['Who else may wake it', 'Quién más puede despertarlo'], ['Ids, one per line; * is anyone. The node’s owners always may.', 'Ids, uno por línea; * es cualquiera. Los dueños del nodo siempre pueden.'], { ...personal, ...who }),
  cd('allowed_users_inheritance', 'switch', true, ['Join the node’s lists', 'Sumar las listas del nodo'], ['Off: its own list is final.', 'Apagado: su propia lista es la definitiva.'], who),
  o('handles', 'list', null, ['Names that wake it', 'Nombres que lo despiertan'], ['Without “@”, one per line. Unset: its key.', 'Sin «@», uno por línea. Sin valor: su clave.'], who),
  cd('access_level', 'choice', 'sandbox', ['What it may do', 'Qué puede hacer'], ['reader < regular < sandbox (everything, boxed) < all (everything, unboxed).', 'reader < regular < sandbox (todo, aislado) < all (todo, sin aislar).'], { choices: ACCESS_LEVELS, ...who }),
  cd('sandboxed', 'switch', null, ['Run isolated by the system', 'Ejecutar aislado por el sistema'], ['Unset: yes on Windows.', 'Sin valor: sí en Windows.'], who),
  cd('allow_new_input', 'choice', 'same_sender', ['Who may steer a running turn', 'Quién puede redirigir un turno en curso'], ['none, the same sender, or anyone.', 'Nadie, el mismo remitente o cualquiera.'], { choices: ['none', 'same_sender', 'any'], ...who }),
  o('public', 'switch', false, ['Public-facing', 'De cara al público'], ['Only its reply text is seen: no train, no stamp, no error line.', 'Solo se ve su respuesta: sin señales, firma ni errores.'], who),
  o('silent', 'switch', false, ['Invisible moderator', 'Moderador invisible'], ['Wakes on strangers’ lines and never speaks.', 'Despierta con mensajes de desconocidos y nunca habla.'], who),
  o('actions', 'picks', null, ['Actions it may run', 'Acciones que puede ejecutar'], ['book, email, group, ban; one per line.', 'book, email, group, ban; una por línea.'], { choices: () => ['book', 'email', 'group', 'ban'], ...who }),
  o('configuration', 'text', null, ['Configuration file', 'Archivo de configuración'], ['Name of a config/agents file: its engine, model and tools.', 'Nombre de un archivo de config/agents: motor, modelo y herramientas.'], { plainName: true, ...cut, when: named }),
  o('configuration.allowed_tools', 'list', null, ['Tools it may use', 'Herramientas que puede usar'], ['all, or one per line.', 'all, o una por línea.'], { word: 'all', ...cut, ...forInline }),
  o('configuration.dangerously_skip_permissions', 'switch', false, ['Skip permission checks', 'Saltar las comprobaciones de permisos'], ['It may do anything you may.', 'Puede hacer todo lo que puedas tú.'], { ...cut, ...forInline }),
  o('fallback_handle.handle', 'list', null, ['Extra names when another is absent', 'Nombres extra cuando otro no está'], ['One per line.', 'Uno por línea.'], who),
  o('fallback_handle.unless_present', 'text', null, ['…unless this number is in the chat', '…salvo que este número esté en el chat'], ['A phone number.', 'Un número de teléfono.'], { ...personal, ...who }),
  o('fallback_handle.unless_peer_alive', 'number', null, ['…unless this port of the other node answers', '…salvo que responda este puerto del otro nodo'], ['A port on this machine.', 'Un puerto de esta máquina.'], { int: true, min: 1, max: 65535, ...who }),
  o('scope', 'text', null, ['Pinned conversation', 'Conversación fija'], ['surface/chat id: one thread everywhere. Unset: one per chat.', 'superficie/id del chat: un solo hilo en todas partes. Sin valor: uno por chat.'], { ...cut, ...forLocal }),
  o('use', 'text', null, ['Account it posts from', 'Cuenta desde la que publica'], ['A connection name under beeper.', 'Nombre de una conexión de beeper.'], who),
  o('relay_channel', 'text', null, ['Chat it forwards to', 'Chat al que reenvía'], ['A relay: chat name or id.', 'Un relé: nombre o id del chat.'], { ...cut, when: relay }),
  o('to', 'text', null, ['Next hop', 'Siguiente salto'], ['being.node, or unset.', 'asistente.nodo, o sin valor.'], { ...cut, when: relay }),
];

// ── the other named maps. `seed`: what a new entry is written with (none: {}). `kids`: maps or lists inside an entry,
// `path` '' being the entry itself; a `seq` is a YAML list, its entries edited but not added. `ids`: a name is any id.
const ACCOUNT_FIELDS = [
  o('account', 'text', null, ['Account label', 'Etiqueta de la cuenta'], ['The Beeper address the token belongs to.', 'La dirección de Beeper a la que pertenece el token.'], personal),
  o('token', 'text', null, ['Token', 'Token'], ['Its Desktop API token.', 'Su token de la API de escritorio.'], secret),
  o('networks', 'list', null, ['Networks it hears', 'Redes que escucha'], ['e.g. whatsapp; one per line. Unset: all.', 'p. ej. whatsapp; una por línea. Sin valor: todas.']),
  o('owner_node', 'text', null, ['Node that wakes on it', 'Nodo que despierta con ella'], ['Unset: every node wakes.', 'Sin valor: despiertan todos.'], adv),
  o('phone', 'text', null, ['Its phone number', 'Su número de teléfono'], ['Used to invite it into side groups.', 'Se usa para invitarla a los grupos aparte.'], { ...personal, ...adv }),
  o('base_url', 'text', null, ['Beeper API address', 'Dirección de la API de Beeper'], ['Unset: found by itself.', 'Sin valor: se busca sola.'], adv),
  o('ws_url', 'text', null, ['Beeper event address', 'Dirección de eventos de Beeper'], ['Unset: from the API address.', 'Sin valor: a partir de la de la API.'], adv),
];
// Who names a connection of limbs.beeper: renamed with it, and it is not removed while named.
const accountUsers = (data, name) => [
  ...(data?.limbs?.beeper?.use === name ? [['limbs', 'beeper', 'use']] : []),
  ...Object.entries(data?.agents ?? {}).flatMap(([agent, a]) => ['use', 'beeper_connection'].filter((k) => a?.[k] === name).map((k) => ['agents', agent, k])),
];
const beeperAccounts = (id, path, title, more = {}) => ({ id, group: 'accounts', path, title, reserved: ['use', 'chat_map', 'auto_update', 'endpoints'], add: true, seed: ['account', ''], fields: ACCOUNT_FIELDS, ...more });
const RELAY_FIELDS = [
  o('bot', 'text', null, ['Their bot’s user id', 'Id de usuario de su bot'], ['As Telegram gives it.', 'Como lo da Telegram.']),
  o('node', 'text', null, ['Their node', 'Su nodo'], ['Its lines are signed with this name.', 'Sus líneas van firmadas con este nombre.']),
  o('chat', 'text', null, ['The shared group', 'El grupo compartido'], ['tg:<chat id>', 'tg:<id del chat>']),
  o('beings', 'list', null, ['Their beings that may speak', 'Sus asistentes que pueden hablar'], ['One per line.', 'Uno por línea.']),
  o('wake', 'list', null, ['Beings of this node they may wake', 'Asistentes de este nodo que pueden despertar'], ['One per line.', 'Uno por línea.'], cut),
];
const client = (top) => [
  ...(top ? [o('client_name', 'text', null, ['Name in the address', 'Nombre en la dirección'], ['Unset: the block’s name.', 'Sin valor: el nombre del bloque.'])] : []),
  o('being', 'text', null, ['Being that answers', 'Asistente que contesta'], ['Its name.', 'Su nombre.']),
  o('title', 'text', null, ['Title', 'Título'], ['Shown on the chat panel.', 'Se muestra en el panel del chat.']),
  o('label', 'text', null, ['Section title in /ayde', 'Título de la sección en /ayde'], ['Unset: the title.', 'Sin valor: el título.'], adv),
  o('allowed_origins', 'list', null, ['Sites that may embed it', 'Sitios que pueden incrustarlo'], ['One per line. Empty: same site only.', 'Uno por línea. Vacío: solo el mismo sitio.'], cut),
  o('identity', 'choice', null, ['Signed visitors', 'Visitantes firmados'], ['The host page’s signed user.', 'El usuario firmado por la página.'], { choices: ['off', 'optional', 'required'], ...cut }),
  o('conversation_by', 'choice', 'session', ['One conversation per', 'Una conversación por'], ['Session, or signed person.', 'Sesión, o persona firmada.'], { choices: ['session', 'identity'], ...adv }),
  o('init', 'choice', false, ['Greet on page load', 'Saludar al cargar la página'], ['prime: sends the page’s opening phrase.', 'prime: envía la frase de apertura de la página.'], { choices: [false, true, 'prime'], ...names(['Off', 'Record only', 'Prime'], ['No', 'Solo registrar', 'Frase inicial']), ...adv }),
  o('seed', 'text', null, ['Folder copied into new sessions', 'Carpeta que se copia en cada sesión'], ['Relative to the node’s folder.', 'Relativa a la carpeta del nodo.'], adv),
  o('ui', 'list', null, ['Look folders', 'Carpetas de aspecto'], ['One per line.', 'Una por línea.'], adv),
  o('places', 'list', null, ['Places on the site', 'Lugares del sitio'], ['One per line.', 'Uno por línea.'], adv),
  o('session_days', 'number', 365, ['Forget an idle session after', 'Olvidar una sesión parada tras'], ['Days.', 'Días.'], { unit: 'd', int: true, min: 1, ...adv }),
  o('max_chars', 'number', 4000, ['Longest message', 'Mensaje más largo'], ['Characters.', 'Caracteres.'], { int: true, min: 1, ...adv }),
  o('rate.messages', 'number', 30, ['Messages per session', 'Mensajes por sesión'], ['Per window.', 'Por ventana.'], { int: true, min: 1, ...adv }),
  o('rate.minutes', 'number', 10, ['…within', '…en un plazo de'], ['Minutes.', 'Minutos.'], { unit: 'min', int: true, min: 1, ...adv }),
  o('rate.turns_per_identity_per_hour', 'number', null, ['Lines per signed person per hour', 'Líneas por persona firmada y hora'], ['Unset: no limit.', 'Sin valor: sin límite.'], { int: true, min: 0, ...adv }),
  o('new_sessions.count', 'number', 30, ['New sessions per address', 'Sesiones nuevas por dirección'], ['Per window.', 'Por ventana.'], { int: true, min: 1, ...adv }),
  o('new_sessions.minutes', 'number', 60, ['…within', '…en un plazo de'], ['Minutes.', 'Minutos.'], { unit: 'min', int: true, min: 1, ...adv }),
  o('team_group', 'number', null, ['Team’s Telegram group', 'Grupo de Telegram del equipo'], ['Each session opens a topic there.', 'Cada sesión abre allí un tema.'], { int: true, ...adv }),
  o('team_name', 'text', null, ['Team name', 'Nombre del equipo'], ['Unset: the title.', 'Sin valor: el título.'], adv),
  o('topic_title', 'text', null, ['Name of a team topic', 'Nombre de un tema del equipo'], ['Can use {title} {sid} and the identity’s claims.', 'Admite {title} {sid} y los datos de la identidad.'], adv),
  o('chat_title', 'text', null, ['Name of a signed chat', 'Nombre de un chat firmado'], ['Same placeholders.', 'Los mismos marcadores.'], adv),
  o('chat_subtitle', 'text', '{user_type}', ['Line under that name', 'Línea bajo ese nombre'], ['Same placeholders.', 'Los mismos marcadores.'], adv),
  o('unique_title', 'switch', false, ['Keep chat names unique', 'Nombres de chat sin repetir'], ['When two would share a name.', 'Cuando dos tendrían el mismo.'], adv),
  o('card_claims', 'list', null, ['Identity data kept on the card', 'Datos de identidad guardados en la ficha'], ['One per line.', 'Uno por línea.'], adv),
  o('before_line.command', 'text', null, ['Command run before each line', 'Orden que se ejecuta antes de cada línea'], ['It runs on this machine.', 'Se ejecuta en esta máquina.'], cut),
  o('before_line.timeout_ms', 'number', null, ['Give it up to', 'Darle como máximo'], ['How long it may take.', 'Cuánto puede tardar.'], { ...ms, int: true, min: 1, ...adv }),
  o('before_line.fail_text', 'text', null, ['Answer when it fails', 'Respuesta cuando falla'], ['Shown to the visitor.', 'Se muestra al visitante.'], adv),
  o('strings', 'pairs', null, ['The chat’s own texts', 'Textos propios del chat'], ['identity, ended, earlier: one per line, name: text.', 'identity, ended, earlier: uno por línea, nombre: texto.'], adv),
  ...(top ? ['ended', 'earlier'].map((k) => o(k, 'text', null, [`Text: ${k}`, `Texto: ${k}`], ['Wins over the same in the texts above.', 'Manda sobre el mismo de los textos de arriba.'], adv)) : []),
];

const MORE_LISTS = [
  beeperAccounts('beeper', ['limbs', 'beeper'], { en: 'Beeper accounts', es: 'Cuentas de Beeper' }, { referrers: accountUsers }),
  beeperAccounts('beeper_old', ['beeper'], { en: 'Beeper accounts (old place, ignored if limbs.beeper is set)', es: 'Cuentas de Beeper (sitio antiguo, se ignora si existe limbs.beeper)' }, { ifPresent: true }),
  {
    id: 'telegram_bots', group: 'accounts', path: ['limbs', 'telegram'], title: { en: 'Telegram bots', es: 'Bots de Telegram' }, reserved: [], add: true, seed: ['account', ''],
    fields: [
      o('account', 'text', null, ['Bot username', 'Usuario del bot'], ['A label. The token is a file in secrets, named after this connection.', 'Una etiqueta. El token es un archivo en secrets, con el nombre de esta conexión.'], personal),
      o('require_owner_present', 'switch', false, ['Answer only where an owner is', 'Contestar solo donde haya un dueño'], ['Off for public bots.', 'Apagado para bots públicos.'], cut),
    ],
    kids: [
      { id: 'peers', path: 'peers', seq: true, label: 'node', title: { en: 'Your other nodes’ bots', es: 'Bots de tus otros nodos' }, reserved: [], fields: [...RELAY_FIELDS,
        o('operator_name', 'text', null, ['Your name on that node', 'Tu nombre en ese nodo'], ['As its spine writes it.', 'Como lo escribe su spine.'], personal),
        o('operator_only', 'switch', false, ['Only you can invoke them', 'Solo tú puedes invocarlos'], ['No name needed on the lines.', 'No hace falta el nombre en las líneas.'], cut)] },
      { id: 'friends', path: 'friends', seq: true, label: 'node', title: { en: 'Friends’ bots', es: 'Bots de amigos' }, reserved: [], fields: [...RELAY_FIELDS,
        o('beeper_chat', 'text', null, ['Same group on Beeper', 'El mismo grupo en Beeper'], ['Optional chat id.', 'Id de chat, opcional.'], adv)] },
    ],
  },
  {
    id: 'app_plugins', group: 'web', path: ['limbs', 'app', 'plugins'], title: { en: 'Web plugins of the app', es: 'Complementos web de la app' }, reserved: [], add: true, seed: ['url', ''],
    fields: [
      o('title', 'text', null, ['Tab title', 'Título de la pestaña'], ['Shown in the app.', 'Se muestra en la app.']),
      o('url', 'text', null, ['Address on this machine', 'Dirección en esta máquina'], ['e.g. http://127.0.0.1:8790', 'p. ej. http://127.0.0.1:8790'], cut),
      o('pending', 'text', null, ['Path of its pending count', 'Ruta de su número de pendientes'], ['Optional.', 'Opcional.'], adv),
    ],
  },
  {
    id: 'mcp', group: 'web', path: ['limbs', 'mcp'], title: { en: 'Voice connectors (Claude, ChatGPT)', es: 'Conectores de voz (Claude, ChatGPT)' }, reserved: [], add: true, seed: ['being', ''],
    fields: [
      o('being', 'text', null, ['Being it talks to', 'Asistente con el que habla'], ['Its name.', 'Su nombre.'], cut),
      o('copy_to', 'text', null, ['Also copy lines to', 'Copiar también las líneas a'], ['e.g. tg:<chat id>', 'p. ej. tg:<id del chat>']),
      o('open', 'switch', false, ['Open to anyone with the address', 'Abierto a quien tenga la dirección'], ['Needs a public group.', 'Necesita un grupo público.'], cut),
      o('group', 'text', null, ['Public group', 'Grupo público'], ['Where visitors’ words are posted.', 'Donde se publica lo que dicen los visitantes.'], adv),
      o('reserved', 'list', null, ['Names visitors may not take', 'Nombres que los visitantes no pueden usar'], ['One per line.', 'Uno por línea.'], adv),
    ],
  },
  { id: 'http_clients', group: 'web', path: ['limbs', 'http', 'clients'], title: { en: 'Web chats', es: 'Chats web' }, reserved: [], add: true, seed: ['being', ''], fields: client(false) },
  // the top-level blocks limbs.http.chatboxes names
  { id: 'chatboxes', group: 'web', path: [], ifPresent: true, title: { en: 'Web chats (their own blocks)', es: 'Chats web (en bloques propios)' }, reserved: [], names: (data) => (Array.isArray(data?.limbs?.http?.chatboxes) ? data.limbs.http.chatboxes.map(String) : []), fields: client(true) },
  {
    id: 'networks', group: 'people', path: ['networks'], title: { en: 'Per network', es: 'Por red' }, reserved: [], add: true, seed: ['allowed_users', []],
    fields: [
      o('admin_chat_ids', 'list', null, ['Command chats', 'Chats de órdenes'], ['Chat ids, one per line.', 'Ids de chat, uno por línea.'], { ...personal, confirm: true }),
      o('allowed_users', 'list', null, ['Who else may command', 'Quién más puede mandar'], ['Sender ids of this network, one per line.', 'Ids de remitentes de esta red, uno por línea.'], { ...personal, confirm: true }),
    ],
  },
  {
    id: 'remote_beings', group: 'people', path: ['remote_beings'], title: { en: 'Beings of other nodes using a browser here', es: 'Asistentes de otros nodos que usan un navegador aquí' }, reserved: [], add: true, seed: ['being', ''],
    fields: [
      o('being', 'text', null, ['Stands in for', 'Actúa como'], ['A being of this node.', 'Un asistente de este nodo.'], cut),
      o('surface', 'text', null, ['Chat surface', 'Superficie del chat'], ['e.g. telegram.', 'p. ej. telegram.']),
      o('slug', 'text', null, ['Chat folder', 'Carpeta del chat'], ['Whose browser it gets.', 'El navegador de ese chat.']),
      o('token_file', 'text', null, ['Secret file', 'Archivo del secreto'], ['Relative to the node’s folder.', 'Relativo a la carpeta del nodo.'], { ...secret, confirm: true }),
    ],
  },
  {
    id: 'closed_chats', group: 'people', path: ['closed_chats'], title: { en: 'Closed chats, by network', es: 'Chats cerrados, por red' }, reserved: [], add: true, fields: [],
    kids: [{ id: 'chats', path: '', title: { en: 'Chats (id)', es: 'Chats (id)' }, reserved: [], add: true, ids: true, fields: [
      o('message', 'text', null, ['What is said there', 'Qué se dice allí'], ['Once. Empty: closed in silence.', 'Una vez. Vacío: cerrado en silencio.'], { multiline: true }),
    ] }],
  },
  {
    id: 'egpt_nodes', group: 'accounts', path: ['egpt_nodes'], title: { en: 'Your nodes and how to reach them', es: 'Tus nodos y cómo llegar a ellos' }, reserved: [], add: true, seed: ['type', 'peer'],
    fields: [
      o('type', 'choice', 'peer', ['This machine or another', 'Esta máquina u otra'], ['self: this one.', 'self: esta.'], { choices: ['self', 'peer'] }),
      o('name', 'text', null, ['Machine name', 'Nombre de la máquina'], ['Shown in the table.', 'Se muestra en la tabla.']),
      o('host', 'text', null, ['SSH target', 'Destino SSH'], ['Unset: the entry’s name.', 'Sin valor: el nombre de la entrada.']),
      o('ip', 'text', null, ['Address', 'Dirección'], ['Optional.', 'Opcional.'], adv),
      o('ip_type', 'choice', null, ['How the address is held', 'Cómo se mantiene la dirección'], ['A note for you.', 'Una nota para ti.'], { choices: ['reserved', 'fixed', 'dhcp'], ...adv }),
    ],
  },
  {
    id: 'heartbeats', group: 'schedules', path: ['heartbeats'], title: { en: 'Heartbeats of the node', es: 'Latidos del nodo' }, reserved: [], add: true, seed: ['frequency', '1h'],
    fields: [
      o('frequency', 'text', null, ['Every', 'Cada'], ['e.g. 30m, 2h.', 'p. ej. 30m, 2h.']),
      o('daily', 'text', null, ['Or every day at', 'O cada día a las'], ['HH:MM', 'HH:MM']),
      o('when', 'text', null, ['Or once at', 'O una vez en'], ['An ISO date and time.', 'Fecha y hora ISO.'], adv),
      o('time_zone', 'text', null, ['Time zone of “daily”', 'Zona horaria de «cada día»'], ['Unset: the node’s.', 'Sin valor: la del nodo.'], adv),
      o('command', 'text', null, ['Command to run', 'Orden a ejecutar'], ['Runs on this machine, not boxed.', 'Se ejecuta en esta máquina, sin aislar.'], cut),
      o('script_path', 'text', null, ['Or a script', 'O un script'], ['A *.x.md file.', 'Un archivo *.x.md.'], cut),
    ],
  },
  {
    id: 'timelines', group: 'schedules', path: ['timelines'], title: { en: 'Timelines', es: 'Líneas de tiempo' }, reserved: [], add: true, seed: ['chats', 'all'],
    fields: [
      o('who', 'list', ['operator'], ['Whose lines', 'De quién son las líneas'], ['Names or ids, one per line.', 'Nombres o ids, uno por línea.'], personal),
      o('chats', 'list', 'all', ['From which chats', 'De qué chats'], ['all, or one per line.', 'all, o uno por línea.'], { word: 'all' }),
      o('names', 'list', null, ['Other names of yours', 'Otros nombres tuyos'], ['Used to read old transcripts.', 'Para leer transcripciones antiguas.'], { ...personal, ...adv }),
      o('agent', 'text', null, ['Being that sums it up', 'Asistente que la resume'], ['Unset: the group’s own.', 'Sin valor: el del grupo.']),
      o('group', 'text', 'eGPT Timelines', ['Chat for the digest', 'Chat del resumen'], ['A chat name.', 'Nombre de un chat.']),
    ],
  },
  {
    id: 'radios', group: 'services', path: ['radio_service'], title: { en: 'Radio stations', es: 'Estaciones de radio' }, reserved: [], add: true, seed: ['enabled', false],
    fields: [
      o('enabled', 'switch', false, ['On the air', 'En el aire'], ['Whether notes are relayed to it.', 'Si se le envían las notas.']),
      o('name', 'text', null, ['Station name', 'Nombre de la estación'], ['Unset: the entry’s name.', 'Sin valor: el nombre de la entrada.']),
      o('listen_url', 'text', null, ['Where to listen', 'Dónde escuchar'], ['A public page.', 'Una página pública.']),
      o('endpoint', 'text', null, ['Station address', 'Dirección de la estación'], ['Its API.', 'Su API.'], adv),
      o('relay_user', 'text', null, ['User name', 'Usuario'], ['To send to it.', 'Para enviarle.'], adv),
      o('relay_password', 'text', null, ['Password', 'Contraseña'], ['Of that user.', 'De ese usuario.'], { ...secret, ...adv }),
      o('default_speaker', 'text', null, ['Speaker for unknown senders', 'Locutor para desconocidos'], ['A station speaker name.', 'Nombre de un locutor de la estación.'], adv),
    ],
  },
  {
    id: 'login_overrides', group: 'services', path: ['login', 'submit_overrides'], title: { en: 'Sites with their own sign-in form (domain)', es: 'Sitios con su propio formulario (dominio)' }, reserved: [], add: true, ids: true, seed: ['url', ''],
    fields: [
      o('url', 'text', null, ['Sign-in address', 'Dirección de inicio de sesión'], ['Where the form is.', 'Donde está el formulario.'], cut),
      o('submit', 'text', null, ['Submit button (CSS)', 'Botón de envío (CSS)'], ['A selector.', 'Un selector.'], adv),
    ],
  },
];

// reserved: keys of the block that are not entries, and no entry may take.
export const LISTS = [
  {
    id: 'transcription_profiles', group: 'voice', path: ['transcription_service'], title: { en: 'Transcription profiles', es: 'Perfiles de transcripción' },
    reserved: ['enabled', 'posts_back', 'posts_back_delay_ms', 'listening_reaction', 'use_config', 'echo'], selected: 'use_config',
    fields: [
      engineList('fallback_order', null, ['Engines, in order', 'Motores, en orden'], ['One per line; the first transcript wins.', 'Uno por línea; gana la primera transcripción.'], PROFILE_NOT),
      engineList('answer_with', null, ['Engines used for other nodes', 'Motores para otros nodos'], ['Answers their requests with these. Unset: none.', 'Contesta sus peticiones con estos. Sin valor: ninguno.'], PROFILE_NOT, adv),
    ],
    engines: { title: { en: 'Engines', es: 'Motores' }, types: TRANSCRIPTION_ENGINES, refs: PROFILE_NOT },
  },
  {
    id: 'voice_profiles', group: 'voice', path: ['voice_service'], title: { en: 'Voice profiles', es: 'Perfiles de voz' },
    reserved: ['use_config', 'server'], selected: 'use_config',
    fields: [
      o('voice', 'text', null, ['Voice', 'Voz'], ['A voice the synthesizer has.', 'Una voz que tenga el sintetizador.']),
      engineList('fallback_order', null, ['Engines, in order', 'Motores, en orden'], ['One per line.', 'Uno por línea.'], ['fallback_order']),
    ],
    engines: { title: { en: 'Engines', es: 'Motores' }, types: { 'piper-server-remote': connectFields(20000) }, refs: ['fallback_order'] },
  },
  { id: 'agents', group: 'agents', path: ['agents'], title: { en: 'Beings', es: 'Asistentes' }, reserved: [], fields: AGENT_FIELDS },
  ...MORE_LISTS,
];

// Top-level keys of CONFIG_SCHEMA with no option or list here, and why (tests/config-catalog.test.mjs). One that is in
// a file all the same gets a control from its value (the page's "Other options in the file").
const why = (reason, keys) => Object.fromEntries(keys.split(' ').map((k) => [k, reason]));
export const NO_CONTROL = {
  ...why('nothing in the code reads it', 'theme show_prompts unix_paths tz_label local_llm emojis mirror tools streaming rooms room heartbeat'),
  ...why('retired command: nothing reads it', 'join end'),
  ...why('read per conversation only, never from config.yaml', 'reply_default'),
};
