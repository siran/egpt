// config-catalog.mjs — the options of config.yaml as DATA, for GET/PUT /app/config (src/spine/app-config.mjs) and the
// app's Node settings page. Documentation in prose stays in config-schema.mjs; this is what a program can use.
// `default` is what the CODE applies when the key is unset (null: unset, nothing assumed); tests/config-catalog.test.mjs
// checks each against the code. Whether a change needs a restart is not typed here: config-swap.mjs isRestartKey says it.
// A later part adds groups by adding entries and taking their keys out of NOT_YET.
import { SYSTEM_MESSAGES, languagePack } from '../src/tools/template.mjs';

export const GROUPS = [
  { id: 'voice', title: { en: 'Voice and transcription', es: 'Voz y transcripción' } },
  { id: 'thinking', title: { en: 'Thinking train and dispatch', es: 'Señales de «pensando» y reparto' } },
  { id: 'replies', title: { en: 'Replies and channels', es: 'Respuestas y canales' } },
  { id: 'messages', title: { en: 'System messages', es: 'Mensajes del sistema' } },
  { id: 'compaction', title: { en: 'Compaction', es: 'Compactación' } },
  { id: 'node', title: { en: 'This node', es: 'Este nodo' } },
  { id: 'updates', title: { en: 'Updates and restarts', es: 'Actualizaciones y reinicios' } },
  { id: 'safety', title: { en: 'Safety limits', es: 'Límites de seguridad' } },
  { id: 'sessions', title: { en: 'Sessions and helpers', es: 'Sesiones y ayudantes' } },
];

// o(path, type, default, label [en, es], help [en, es], more)
const o = (path, type, def, label, help, more = {}) => ({ path, type, default: def, label: { en: label[0], es: label[1] }, help: { en: help[0], es: help[1] }, ...more });
const ms = { unit: 'ms' };
const adv = { advanced: true };
const cut = { advanced: true, confirm: true };
const secret = { secret: true };
const personal = { personal: true };
const names = (en, es) => ({ choiceLabels: { en, es } });

const voice = [
  o('transcription_service.enabled', 'switch', true, ['Transcribe voice notes', 'Transcribir notas de voz'], ['Voice notes are heard: transcribed for the beings and the log.', 'Las notas de voz se escuchan: se transcriben para los asistentes y el registro.']),
  o('transcription_service.posts_back', 'switch', false, ['Post the transcript in the chat', 'Publicar la transcripción en el chat'], ['Says the 👂 transcript in the chat. Chats can override it.', 'Escribe la transcripción 👂 en el chat. Cada chat puede cambiarlo.']),
  o('transcription_service.posts_back_delay_ms', 'number', 300000, ['Delay before the 👂 post', 'Espera antes de publicar el 👂'], ['How long after a note before its transcript is posted. 0: at once. -1: never.', 'Cuánto después de la nota se publica su transcripción. 0: enseguida. -1: nunca.'], { ...ms, int: true }),
  o('transcription_service.listening_reaction', 'choice', false, ['🎧 while transcribing', '🎧 mientras transcribe'], ['Puts 🎧 on a voice note while this node decodes it.', 'Pone 🎧 en una nota de voz mientras este nodo la transcribe.'], { choices: [false, true, 'operator'], ...names(['Off', 'Every note', 'Only mine'], ['No', 'En todas', 'Solo las mías']) }),
  o('transcription_service.use_config', 'choice', null, ['Transcription profile', 'Perfil de transcripción'], ['Which profile of transcription_service this node uses.', 'Qué perfil de transcription_service usa este nodo.'], { choices: (cfg) => profiles(cfg.transcription_service), ...adv }),
  o('transcription_service.echo.timeout_ms', 'number', 20000, ['Wait for the other node’s 👂', 'Espera al 👂 del otro nodo'], ['With two nodes on one account: how long the second waits before posting the transcript itself.', 'Con dos nodos en una cuenta: cuánto espera el segundo antes de publicar él la transcripción.'], { ...ms, int: true, min: 0, fallback: ['echo_timeout_ms'], ...adv }),
  o('transcription_service.echo.peer_priority', 'list', null, ['Nodes that may post the 👂', 'Nodos que pueden publicar el 👂'], ['Node names sharing this account, this one included. Unset: only this node.', 'Nombres de los nodos que comparten la cuenta, incluido este. Sin valor: solo este.'], { fallback: ['echo_priority', 'peer_nodes'], ...adv }),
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
  folder_mixed: ['Two chats in one folder', 'Dos chats en una carpeta'], untranscribed_notes: ['Voice notes without text', 'Notas de voz sin texto'],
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
  o('node_name', 'text', null, ['Node name', 'Nombre del nodo'], ['Signs everything this node sends. Change it by hand: other settings depend on it.', 'Firma todo lo que envía este nodo. Cámbialo a mano: otros ajustes dependen de él.'], { readonly: true }),
  o('node_alias', 'list', null, ['Other names it answers to', 'Otros nombres a los que responde'], ['One per line.', 'Uno por línea.'], adv),
  o('user_name', 'text', null, ['Your name', 'Tu nombre'], ['Shown as <name>@<surface>.', 'Se muestra como <nombre>@<superficie>.'], personal),
  o('default_time_zone', 'timezone', null, ['Time zone', 'Zona horaria'], ['e.g. Europe/Madrid. Unset: the machine’s own.', 'p. ej. Europe/Madrid. Sin valor: la de la máquina.']),
  o('node_role', 'choice', null, ['Role on a shared account', 'Papel en una cuenta compartida'], ['With two nodes on one account. Unset: a single node.', 'Con dos nodos en una cuenta. Sin valor: un solo nodo.'], { choices: ['primary', 'secondary'], ...adv }),
  o('peer_nodes', 'list', null, ['Nodes sharing this account', 'Nodos que comparten la cuenta'], ['This one included, one per line.', 'Incluido este, uno por línea.'], adv),
  o('timelines_enabled', 'switch', false, ['Timelines', 'Líneas de tiempo'], ['Captures what happens for the timelines.', 'Guarda lo que ocurre para las líneas de tiempo.']),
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
  o('sandbox_oauth_token', 'text', null, ['Claude token for sandboxed turns', 'Token de Claude para turnos aislados'], ['Unset: the token file in secrets.', 'Sin valor: el archivo de token en secrets.'], { ...secret, ...adv }),
];

const GROUPED = { voice, thinking, replies, messages, compaction, node, updates, safety, sessions };
export const OPTIONS = Object.entries(GROUPED).flatMap(([group, list]) => list.map((x) => ({ group, ...x })));

// Top-level keys of CONFIG_SCHEMA no option here covers yet, and why. Each is in exactly one of the two places
// (tests/config-catalog.test.mjs).
const part = (note, keys) => Object.fromEntries(keys.split(' ').map((k) => [k, note]));
export const NOT_YET = {
  ...part('named maps: agents and who may command them', 'agents conversation_defaults networks remote_beings brains rooms room privileged_browser allowed_paths agents_list closed_chats'),
  ...part('named maps: accounts and transports', 'limbs beeper beeper_token telegram signal whatsapp shell peer_spine egpt_nodes mesh'),
  ...part('named maps: schedules and outboxes', 'heartbeat heartbeats timelines outbox_targets rclone global_read_paths book email login'),
  ...part('signatures, groups and messaging commands', 'bridge_signature_open bridge_signature_close agent_signature_open agent_signature_close group_title group_title_prefix join split send end msg msg_approval aliases emojis'),
  ...part('sync, probes and machine setup', 'sync dir_sync wake_up ear_probe chrome mirror tools local_llm radio_service radio_blocked_senders'),
  ...part('shell (terminal) display', 'theme show_prompts unix_paths tz_label'),
  ...part('read per conversation only, never from config.yaml', 'reply_default'),
  ...part('legacy: superseded by transcription_service.echo', 'echo_priority echo_timeout_ms'),
  ...part('no reader in the code', 'streaming'),
};
