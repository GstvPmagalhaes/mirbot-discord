import 'dotenv/config';
import { MessageFlags } from 'discord.js';
import type { GuildBasedChannel, Interaction, Message, SendableChannels } from 'discord.js';
import { fetch as undiciFetch } from 'undici';
import { promises as fs } from 'node:fs';
import {
  GUGUVERSARIO_CARD,
  RETIRED_MYTHIC_CARDS,
  getRarityMeta,
  drawUniqueCards,
  cardsPool,
} from './utils/images.js';
import type { Card } from './utils/images.js';
import { renderDropImage } from './drop-image.js';
import {
  albumFilters,
  isAlbumFilter,
  renderAlbumPage,
} from './album-image.js';
import type { AlbumFilter } from './album-image.js';
import {
  EXODIA_PART_IDS,
  findFusionRecipe,
  fuseCards,
  fusionRecipes,
  getFusionAnimationUrl,
} from './fusions.js';
import {
  Client,
  GatewayIntentBits,
  Partials,
  Events,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} from 'discord.js';

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection em Promise:', reason);
  process.exit(1);
});

process.on('uncaughtException', (err, origin) => {
  console.error(`Uncaught Exception (${origin}):`, err);
  process.exit(1);
});

const DISCORD_CONNECT_RETRY_DELAYS_MS = [1_000, 3_000];

function hasErrorCode(error: unknown, expectedCode: string, seen = new Set<unknown>()): boolean {
  if (typeof error !== 'object' || error === null || seen.has(error)) return false;
  seen.add(error);

  if ('code' in error && error.code === expectedCode) return true;
  if ('cause' in error && hasErrorCode(error.cause, expectedCode, seen)) return true;
  if (error instanceof AggregateError) {
    return error.errors.some((item) => hasErrorCode(item, expectedCode, seen));
  }

  return false;
}

function wait(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
  rest: {
    // O @discordjs/rest não repete UND_ERR_CONNECT_TIMEOUT por padrão.
    timeout: 45_000,
    async makeRequest(url, options) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await undiciFetch(url, options);
        } catch (error) {
          const retryDelay = DISCORD_CONNECT_RETRY_DELAYS_MS[attempt];
          if (!hasErrorCode(error, 'UND_ERR_CONNECT_TIMEOUT') || retryDelay === undefined) {
            throw error;
          }

          console.warn(
            `Timeout ao conectar na API do Discord. Nova tentativa em ${retryDelay / 1_000}s ` +
            `(${attempt + 2}/${DISCORD_CONNECT_RETRY_DELAYS_MS.length + 1}).`
          );
          await wait(retryDelay);
        }
      }
    },
  },
});

//batalhas
interface Battle {
  desafianteId: string;
  alvoId: string;
  cartaDesafiante: Card;
  cartaAlvo: Card | null;
  status: 'waiting' | 'ready';
  createdAt: number;
}

interface DropSession {
  kind: 'personal' | 'automatic';
  userId?: string;
  options: Card[];
  messageId: string;
  createdAt: number;
  expiresAt?: number;
}

interface AutomaticDropSlot {
  at: number;
  completed: boolean;
}

interface AutomaticDropState {
  date: string;
  slots: AutomaticDropSlot[];
}

interface RepeatedCard {
  card: Card;
  count: number;
}

const battles = new Map<string, Battle>();
const BATTLE_TIMEOUT = 2 * 60 * 1000;
const DAILY_FILE = './daily.json';
let dailyClaims = new Map<string, string>();
const AUTOMATIC_DROP_FILE = './auto-drops.json';
const AUTOMATIC_DROP_LIFETIME_MS = 5 * 60 * 1000;
const AUTOMATIC_DROP_RETRY_MS = 10 * 60 * 1000;
let automaticDropState: AutomaticDropState | undefined;
let automaticDropTimers: NodeJS.Timeout[] = [];
let automaticDropRolloverTimer: NodeJS.Timeout | undefined;

// cooldown e inventário
const REPEAT_PAGE_SIZE = 10;
const cooldowns = new Map<string, number>(); // userId -> timestamp
const INVENTORY_FILE = './inventory.json';
const PAGE_SIZE = 10; 
let inventory = new Map<string, Card[]>();
const sessions = new Map<string, DropSession>();
const activeFusionUsers = new Set<string>();

const albumCatalog = (() => {
  const cards = new Map<string, Card>();
  const collectibleCards = [
    ...cardsPool,
    ...RETIRED_MYTHIC_CARDS,
    GUGUVERSARIO_CARD,
    ...fusionRecipes.flatMap((recipe) => recipe.results),
  ];
  for (const card of collectibleCards) cards.set(card.id, card);
  return [...cards.values()];
})();

function buildRepeatPage(userId: string, page = 1) {
  const userInventory = inventory.get(userId) || [];

  // agrupa por id
  const map = new Map<string, RepeatedCard>();
  for (const card of userInventory) {
    const entry = map.get(card.id) || { card, count: 0 };
    entry.count += 1;
    map.set(card.id, entry);
  }

  // filtra só repetidas
  const repetidas = [...map.values()].filter((e) => e.count > 1);
  const total = repetidas.length;

  if (total === 0) {
    return {
      content: '🔁 Você não tem cartas repetidas.',
      components: []
    };
  }

  const totalPages = Math.max(1, Math.ceil(total / REPEAT_PAGE_SIZE));
  if (page < 1) page = 1;
  if (page > totalPages) page = totalPages;

  const start = (page - 1) * REPEAT_PAGE_SIZE;
  const end = start + REPEAT_PAGE_SIZE;
  const slice = repetidas.slice(start, end);

  const lines = slice.map((e, i) => {
    const meta = getRarityMeta(e.card);
    return `${start + i + 1}. ${e.card.name} — ${meta.label} (x${e.count})  [\`${e.card.id}\`]`;
  });

  const header =
    `🔁 **Cartas repetidas:** (${total} no total) — pág. ${page}/${totalPages}\n`;

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`repeat:${userId}:${page}:first`)
      .setLabel('≪')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === 1),
    new ButtonBuilder()
      .setCustomId(`repeat:${userId}:${page}:prev`)
      .setLabel('<')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === 1),
    new ButtonBuilder()
      .setCustomId(`repeat:${userId}:${page}:next`)
      .setLabel('>')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === totalPages),
    new ButtonBuilder()
      .setCustomId(`repeat:${userId}:${page}:last`)
      .setLabel('≫')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === totalPages)
  );

  return {
    content: header + lines.join('\n'),
    components: [row]
  };
}

const DAILY_EXODIA_CHANCE = 0.02;
const DAILY_JACKPOT_CHANCE = 0.07;
const DAILY_JACKPOT_CARD_ID = 'vegetaminion';
const GUGUVERSARIO_EVENT_DATE = '2026-09-25';
const GUGUVERSARIO_DROP_CHANCE = 0.20;

function findCardById(cardId: string) {
  return cardsPool.find((c) => c.id === cardId);
}

function getDailyRegularCards() {
  const specialCardIds = new Set([DAILY_JACKPOT_CARD_ID, ...EXODIA_PART_IDS]);

  return cardsPool.filter(
    (card) =>
      !specialCardIds.has(card.id) &&
      card.rarity !== 'daily' &&
      card.rarity !== 'mitico'
  );
}

function drawDropCards(quantity: number, ownedCardIds: ReadonlySet<string>): Card[] {
  const eventIsActive = getSaoPauloDateKey() === GUGUVERSARIO_EVENT_DATE;
  const eventCardDropped = eventIsActive && Math.random() < GUGUVERSARIO_DROP_CHANCE;

  if (!eventCardDropped || quantity < 1) {
    return drawUniqueCards(quantity, cardsPool, ownedCardIds);
  }

  const cards = drawUniqueCards(quantity - 1, cardsPool, ownedCardIds);
  const eventCardPosition = Math.floor(Math.random() * quantity);
  cards.splice(eventCardPosition, 0, GUGUVERSARIO_CARD);
  return cards;
}

async function loadDailyClaims() {
  try {
    const data = await fs.readFile(DAILY_FILE, 'utf8');
    const obj = JSON.parse(data) as Record<string, string>;
    dailyClaims = new Map(Object.entries(obj));
    console.log(`Daily carregado: ${dailyClaims.size} usuário(s).`);
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      console.log('Nenhum daily salvo ainda, começando do zero.');
    } else {
      console.error('Erro ao carregar daily:', err);
    }
  }
}

  function getSaoPauloDateKey(date = new Date()) {
    const dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return dtf.format(date); // "YYYY-MM-DD"
  }

  async function saveDailyClaims() {
    try {
      const obj = Object.fromEntries(dailyClaims);
      await writeJsonAtomically(DAILY_FILE, obj);
    } catch (err) {
      console.error('Erro ao salvar daily:', err);
    }
  }

function getTimeZoneOffsetMilliseconds(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const representedAsUtc = Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day),
    Number(values.hour),
    Number(values.minute),
    Number(values.second)
  );
  return representedAsUtc - date.getTime();
}

function getSaoPauloMidnight(dateKey: string) {
  const [year, month, day] = dateKey.split('-').map(Number);
  const localAsUtc = Date.UTC(year!, month! - 1, day!);
  let instant = localAsUtc;
  for (let attempt = 0; attempt < 2; attempt++) {
    instant = localAsUtc - getTimeZoneOffsetMilliseconds(
      new Date(instant),
      'America/Sao_Paulo'
    );
  }
  return instant;
}

function getNextDateKey(dateKey: string) {
  const [year, month, day] = dateKey.split('-').map(Number);
  const nextDay = new Date(Date.UTC(year!, month! - 1, day! + 1));
  return [
    nextDay.getUTCFullYear(),
    String(nextDay.getUTCMonth() + 1).padStart(2, '0'),
    String(nextDay.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

function randomTimestamp(start: number, end: number) {
  if (end <= start) return start;
  return Math.floor(start + Math.random() * (end - start));
}

function createAutomaticDropState(date: string, now = Date.now()): AutomaticDropState {
  const dayStart = getSaoPauloMidnight(date);
  const dayEnd = getSaoPauloMidnight(getNextDateKey(date));
  const start = Math.max(dayStart, now + 60_000);
  const end = Math.max(start + 2_000, dayEnd - 60_000);
  const middle = start + Math.floor((end - start) / 2);

  return {
    date,
    slots: [
      { at: randomTimestamp(start, middle), completed: false },
      { at: randomTimestamp(Math.min(middle + 1, end), end), completed: false },
    ],
  };
}

function isAutomaticDropState(value: unknown): value is AutomaticDropState {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<AutomaticDropState>;
  return typeof candidate.date === 'string' &&
    Array.isArray(candidate.slots) &&
    candidate.slots.length === 2 &&
    candidate.slots.every((slot) =>
      typeof slot === 'object' && slot !== null &&
      typeof (slot as AutomaticDropSlot).at === 'number' &&
      typeof (slot as AutomaticDropSlot).completed === 'boolean'
    );
}

async function loadAutomaticDropState() {
  try {
    const data = await fs.readFile(AUTOMATIC_DROP_FILE, 'utf8');
    const parsed: unknown = JSON.parse(data);
    if (isAutomaticDropState(parsed)) automaticDropState = parsed;
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') {
      console.error('Erro ao carregar agenda de drops automáticos:', error);
    }
  }
}

async function saveAutomaticDropState() {
  if (!automaticDropState) return;
  await writeJsonAtomically(AUTOMATIC_DROP_FILE, automaticDropState);
}

async function ensureAutomaticDropState() {
  const today = getSaoPauloDateKey();
  const now = Date.now();
  if (!automaticDropState || automaticDropState.date !== today) {
    automaticDropState = createAutomaticDropState(today, now);
    await saveAutomaticDropState();
    return;
  }

  const missedSlots = automaticDropState.slots.filter(
    (slot) => !slot.completed && slot.at < now - 60_000
  );
  if (missedSlots.length === 0) return;

  const end = getSaoPauloMidnight(getNextDateKey(today)) - 60_000;
  const available = Math.max(missedSlots.length * 5_000, end - now - 60_000);
  const segment = available / missedSlots.length;
  missedSlots.forEach((slot, index) => {
    const segmentStart = now + 60_000 + segment * index;
    const segmentEnd = now + 60_000 + segment * (index + 1);
    slot.at = randomTimestamp(segmentStart, segmentEnd);
  });
  await saveAutomaticDropState();
}

function drawAutomaticDropCards() {
  const requiredRarities: Card['rarity'][] = ['lendario', 'supremo', 'mitico'];
  const cards = requiredRarities.map((rarity) => {
    const pool = cardsPool.filter((card) => card.rarity === rarity);
    const card = drawUniqueCards(1, pool)[0];
    if (!card) throw new Error(`Não há carta configurada para o drop ${rarity}.`);
    return card;
  });

  for (let index = cards.length - 1; index > 0; index--) {
    const target = Math.floor(Math.random() * (index + 1));
    [cards[index], cards[target]] = [cards[target]!, cards[index]!];
  }
  return cards;
}

async function resolveAutomaticDropChannel(): Promise<SendableChannels | undefined> {
  const configuredChannelId = process.env.AUTO_DROP_CHANNEL_ID?.trim();
  if (configuredChannelId) {
    const channel = await client.channels.fetch(configuredChannelId);
    if (channel?.isSendable()) return channel;
    console.error(`AUTO_DROP_CHANNEL_ID não aponta para um canal de texto: ${configuredChannelId}`);
    return undefined;
  }

  for (const guild of client.guilds.cache.values()) {
    const canUseChannel = (channel: GuildBasedChannel) =>
      channel.isSendable() &&
      !channel.isThread() &&
      Boolean(channel.permissionsFor(client.user!)?.has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.AttachFiles,
      ]));
    const namedChannel = guild.channels.cache.find((channel) =>
      canUseChannel(channel) &&
      /drop|carta/i.test(channel.name)
    );
    if (namedChannel?.isSendable()) return namedChannel;
    if (guild.systemChannel && canUseChannel(guild.systemChannel)) return guild.systemChannel;

    const fallback = guild.channels.cache.find(canUseChannel);
    if (fallback?.isSendable()) return fallback;
  }

  return undefined;
}

function buildDropButtons(sessionId: string, optionCount: number, disabled = false) {
  const emojis = ['1️⃣', '2️⃣', '3️⃣'];
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    Array.from({ length: optionCount }, (_, index) =>
      new ButtonBuilder()
        .setCustomId(`card:${sessionId}:${index}`)
        .setEmoji(disabled ? '🤍' : emojis[index] || '🎴')
        .setLabel(disabled ? String(index + 1) : '.')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled)
    )
  );
}

function formatDropCardList(cards: Card[]) {
  return cards
    .map((card, index) => `\`${index + 1}.\` ${getRarityMeta(card).label} | **${card.name}**`)
    .join('\n');
}

function automaticDropContent(cards: Card[], ending?: string) {
  return `✨ **DROP ESPECIAL AUTOMÁTICO!** ✨\n\n${formatDropCardList(cards)}\n\n${
    ending || 'A primeira pessoa a escolher leva a carta. Este drop expira em **5 minutos**!'
  }`;
}

function scheduleAutomaticDropExpiration(sessionId: string, message: Message) {
  setTimeout(() => {
    const session = sessions.get(sessionId);
    if (!session || session.kind !== 'automatic') return;
    sessions.delete(sessionId);
    void message.edit({
      content: automaticDropContent(session.options, '⌛ O drop expirou sem nenhuma carta coletada.'),
      components: [buildDropButtons(sessionId, session.options.length, true)],
    }).catch((error) => console.error('Erro ao expirar drop automático:', error));
  }, AUTOMATIC_DROP_LIFETIME_MS);
}

async function runAutomaticDrop(slotIndex: number) {
  const state = automaticDropState;
  const slot = state?.slots[slotIndex];
  if (!state || !slot || slot.completed || state.date !== getSaoPauloDateKey()) return;

  try {
    const channel = await resolveAutomaticDropChannel();
    if (!channel) throw new Error('Nenhum canal disponível para o drop automático.');

    const options = drawAutomaticDropCards();
    const sessionId = createSessionId();
    const { attachment } = await createDropImage(options);
    const message = await channel.send({
      content: automaticDropContent(options),
      components: [buildDropButtons(sessionId, options.length)],
      files: [attachment],
    });
    const now = Date.now();
    sessions.set(sessionId, {
      kind: 'automatic',
      options,
      messageId: message.id,
      createdAt: now,
      expiresAt: now + AUTOMATIC_DROP_LIFETIME_MS,
    });
    scheduleAutomaticDropExpiration(sessionId, message);
    slot.completed = true;
    await saveAutomaticDropState().catch((error) => {
      console.error('Drop enviado, mas não foi possível salvar a agenda:', error);
    });
    console.log(`Drop automático ${slotIndex + 1}/2 enviado no canal ${channel.id}.`);
  } catch (error) {
    console.error('Erro ao enviar drop automático; nova tentativa será feita:', error);
    slot.at = Date.now() + AUTOMATIC_DROP_RETRY_MS;
    await saveAutomaticDropState().catch((saveError) => {
      console.error('Erro ao reagendar drop automático:', saveError);
    });
    await scheduleAutomaticDrops();
  }
}

async function scheduleAutomaticDrops() {
  automaticDropTimers.forEach(clearTimeout);
  automaticDropTimers = [];
  if (automaticDropRolloverTimer) clearTimeout(automaticDropRolloverTimer);

  await ensureAutomaticDropState();
  const state = automaticDropState!;
  state.slots.forEach((slot, index) => {
    if (slot.completed) return;
    const delay = Math.max(1_000, slot.at - Date.now());
    automaticDropTimers.push(setTimeout(() => void runAutomaticDrop(index), delay));
    console.log(
      `Drop automático ${index + 1}/2 agendado para ${new Date(slot.at).toLocaleString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
      })}.`
    );
  });

  const nextDay = getSaoPauloMidnight(getNextDateKey(state.date));
  automaticDropRolloverTimer = setTimeout(
    () => void scheduleAutomaticDrops(),
    Math.max(1_000, nextDay - Date.now() + 1_000)
  );
}

function matchesInventoryFilter(card: Card, filter: string) {
  switch (filter) {
    case 'comum':
    case 'raro':
    case 'epico':
    case 'lendario':
    case 'supremo':
    case 'times':
    case 'monkeys':
      return card.rarity === filter;
    case 'mitico':
      return card.rarity === 'mitico' || card.rarity === 'daily';
    default:
      return true;
  }
}

function buildInventoryPage(userId: string, page = 1, filter = 'all') {
  const userInventory = inventory.get(userId) || [];
  const total = userInventory.length;

  // contagem por raridade no inventário inteiro
  const rarityCounts = userInventory.reduce<Record<string, number>>(
    (acc, card) => {
      acc[card.rarity] = (acc[card.rarity] || 0) + 1;
      return acc;
    },
    {}
  );

  const comumCount    = rarityCounts.comum    || 0;
  const raroCount     = rarityCounts.raro     || 0;
  const epicoCount    = rarityCounts.epico    || 0;
  const lendarioCount = rarityCounts.lendario || 0;
  const supremoCount = rarityCounts.supremo || 0;
  const timesCount = rarityCounts.times || 0;
  const monkeysCount = rarityCounts.monkeys || 0;
  const miticoCount = (rarityCounts.daily || 0) + (rarityCounts.mitico || 0);

  // Preserva a posição original para o número continuar válido após o filtro.
  const inventoryEntries = userInventory.map((card, inventoryIndex) => ({
    card,
    inventoryIndex,
  }));
  let filterLabel = 'todas';
  switch (filter) {
    case 'comum':
      filterLabel = 'comuns';
      break;
    case 'raro':
      filterLabel = 'raros';
      break;
    case 'epico':
      filterLabel = 'épicos';
      break;
    case 'lendario':
      filterLabel = 'lendários';
      break;
    case 'supremo':
      filterLabel = 'supremos';
      break;
    case 'mitico':
      filterLabel = 'miticos';
      break;
    case 'times':
      filterLabel = 'times';
      break;
    case 'monkeys':
      filterLabel = 'monkeys';
      break;
    default:
      filter = 'all';
      break;
  }

  const displayInventory = inventoryEntries.filter(({ card }) =>
    matchesInventoryFilter(card, filter)
  );

  const filteredTotal = displayInventory.length;
  const totalPages = Math.max(1, Math.ceil(filteredTotal / PAGE_SIZE));
  if (page < 1) page = 1;
  if (page > totalPages) page = totalPages;

  const start = (page - 1) * PAGE_SIZE;
  const end = start + PAGE_SIZE;
  const slice = displayInventory.slice(start, end);

  const lines = slice.map(({ card, inventoryIndex }) => {
    const meta = getRarityMeta(card);
    return `\`${inventoryIndex + 1}.\` ${card.name} — ${meta.label} — ID: \`${card.id}\``;
  });

  const header =
    `📦 **Suas cartas** (filtro: ${filterLabel}) ` +
    `(**COMUM**: ${comumCount} | **RARO**: ${raroCount} | **EPICA**: ${epicoCount} | ` +
    `**LENDARIA**: ${lendarioCount} | **SUPREMA**: ${supremoCount} | **MITICA**: ${miticoCount} | ` +
    `**TIMES**: ${timesCount} | **MONKEYS**: ${monkeysCount}) ` +
    `— ${total} no total — pág. ${page}/${totalPages}`;

  const content =
    lines.length > 0 ? header + '\n' + lines.join('\n') : header + '\n_(sem cartas nessa página)_';

  // botões guardam também o filtro
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`inv:${userId}:${page}:${filter}:first`)
      .setLabel('≪')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === 1),
    new ButtonBuilder()
      .setCustomId(`inv:${userId}:${page}:${filter}:prev`)
      .setLabel('<')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === 1),
    new ButtonBuilder()
      .setCustomId(`inv:${userId}:${page}:${filter}:next`)
      .setLabel('>')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === totalPages),
    new ButtonBuilder()
      .setCustomId(`inv:${userId}:${page}:${filter}:last`)
      .setLabel('≫')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === totalPages)
  );

  return {
    content,
    components: [row],
  };
}

function parseAlbumFilter(value?: string): AlbumFilter {
  const normalized = value
    ?.trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '') ?? 'all';
  const aliases: Record<string, AlbumFilter> = {
    todas: 'all',
    todos: 'all',
    comum: 'comum',
    comuns: 'comum',
    rara: 'raro',
    raras: 'raro',
    raro: 'raro',
    raros: 'raro',
    epica: 'epico',
    epicas: 'epico',
    epico: 'epico',
    epicos: 'epico',
    lendaria: 'lendario',
    lendarias: 'lendario',
    lendario: 'lendario',
    lendarios: 'lendario',
    suprema: 'supremo',
    supremas: 'supremo',
    supremo: 'supremo',
    supremos: 'supremo',
    mitica: 'mitico',
    miticas: 'mitico',
    mitico: 'mitico',
    miticos: 'mitico',
    time: 'times',
    times: 'times',
    monkey: 'monkeys',
    monkeys: 'monkeys',
    efemera: 'efemera',
    efemeras: 'efemera',
  };
  return aliases[normalized] ?? (isAlbumFilter(normalized) ? normalized : 'all');
}

async function buildAlbumPage(
  userId: string,
  displayName: string,
  page = 1,
  filter: AlbumFilter = 'all'
) {
  const result = await renderAlbumPage({
    catalog: albumCatalog,
    inventory: inventory.get(userId) || [],
    displayName,
    page,
    filter,
  });
  const fileName = `album_${userId}_${Date.now()}.png`;
  const attachment = new AttachmentBuilder(result.buffer, { name: fileName });

  const navigation = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`album:${userId}:${result.page}:${filter}:first`)
      .setLabel('≪')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(result.page === 1),
    new ButtonBuilder()
      .setCustomId(`album:${userId}:${result.page}:${filter}:prev`)
      .setLabel('‹')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(result.page === 1),
    new ButtonBuilder()
      .setCustomId(`album:${userId}:${result.page}:${filter}:page`)
      .setLabel(`${result.page}/${result.totalPages}`)
      .setStyle(ButtonStyle.Primary)
      .setDisabled(true),
    new ButtonBuilder()
      .setCustomId(`album:${userId}:${result.page}:${filter}:next`)
      .setLabel('›')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(result.page === result.totalPages),
    new ButtonBuilder()
      .setCustomId(`album:${userId}:${result.page}:${filter}:last`)
      .setLabel('≫')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(result.page === result.totalPages)
  );

  const filterMenu = new StringSelectMenuBuilder()
    .setCustomId(`album-filter:${userId}`)
    .setPlaceholder('Filtrar o álbum por raridade')
    .addOptions(
      albumFilters.map((item) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(item.label)
          .setValue(item.value)
          .setEmoji(item.emoji)
          .setDefault(item.value === filter)
      )
    );
  const filters = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(filterMenu);

  return {
    payload: {
      content:
        `📖 **Álbum de <@${userId}>** • ` +
        `**${result.ownedUnique}/${result.totalUnique}** cartas únicas • ` +
        `**${result.totalCopies}** cópias no inventário`,
      files: [attachment],
      components: [navigation, filters],
    },
    page: result.page,
    totalPages: result.totalPages,
  };
}

function prewarmAdjacentAlbumPage(
  userId: string,
  displayName: string,
  currentPage: number,
  totalPages: number,
  filter: AlbumFilter
) {
  const adjacentPage = currentPage < totalPages
    ? currentPage + 1
    : currentPage > 1
      ? currentPage - 1
      : null;
  if (adjacentPage === null) return;

  void renderAlbumPage({
    catalog: albumCatalog,
    inventory: inventory.get(userId) || [],
    displayName,
    page: adjacentPage,
    filter,
  }).catch((error) => {
    console.error(`Erro ao pré-carregar a página ${adjacentPage} do álbum:`, error);
  });
}

async function loadInventory() {
  try {
    const data = await fs.readFile(INVENTORY_FILE, 'utf8');
    const obj = JSON.parse(data) as Record<string, Card[]>;

    // obj = { "userId1": [cards...], "userId2": [...] }
    inventory = new Map(
      Object.entries(obj).map(([userId, cards]) => [userId, cards])
    );

    console.log(`Inventário carregado: ${inventory.size} usuário(s).`);
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') {
      console.log('Nenhum inventário salvo ainda, começando do zero.');
    } else {
      console.error('Erro ao carregar inventário:', err);
    }
  }
}

async function saveInventory(): Promise<boolean> {
  try {
    const obj = Object.fromEntries(inventory); // Map -> objeto plano
    await writeJsonAtomically(INVENTORY_FILE, obj);
    // console.log('Inventário salvo.');
    return true;
  } catch (err) {
    console.error('Erro ao salvar inventário:', err);
    return false;
  }
}

const COOLDOWN_MS = 8 * 60 * 1000;

function createSessionId() {
  return `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
}

client.once(Events.ClientReady, () => {
  console.log(`Logado como ${client.user?.tag} (ID: ${client.user?.id})`);
  void scheduleAutomaticDrops().catch((error) => {
    console.error('Erro ao iniciar agenda de drops automáticos:', error);
  });
});


async function createDropImage(cards: Card[]) {
  console.log(
    'Drop atual:',
    cards.map((c) => `${c.id}`)
  );
  const finalBuffer = await renderDropImage(cards);

  const fileName = `drop_${Date.now()}.png`;
  const attachment = new AttachmentBuilder(finalBuffer, { name: fileName });

  return { attachment, fileName };
}

async function handleMessage(message: Message<true>) {
  const raw = message.content.trim();
  const content = raw.toLowerCase();
  const userId = message.author.id;

  if (content === '!repetidas') {
    const payload = buildRepeatPage(userId, 1);
    await message.reply(payload);
    return;
  }

  //BAFAO
  if (content.startsWith('!bafao')) {
    const parts = raw.split(/\s+/);
    if (parts.length < 3) {
      await message.reply('Uso: `!bafao @pessoa id_da_carta`');
      return;
    }

    const target = message.mentions.users.first();
    if (!target) {
      await message.reply('Você precisa mencionar alguém.');
      return;
    }

    const cardId = parts[2];
    const desafianteId = message.author.id;
    const alvoId = target.id;

    if (desafianteId === alvoId) {
      await message.reply('Você não pode desafiar você mesmo, paizão 😂');
      return;
    }

    // verifica carta do desafiante
    const inv = inventory.get(desafianteId) || [];
    const cartaDesafiante = inv.find((c) => c.id === cardId);

    if (!cartaDesafiante) {
      await message.reply('Você não tem essa carta para apostar.');
      return;
    }

    // cria chave
    const key = `${desafianteId}:${alvoId}`;
    if (battles.has(key)) {
      await message.reply('Já existe um bafão pendente entre vocês!');
      return;
    }

    const battle: Battle = {
      desafianteId,
      alvoId,
      cartaDesafiante,
      cartaAlvo: null,
      status: 'waiting',
      createdAt: Date.now(),
    };

    battles.set(key, battle);

    // timeout automatico
    setTimeout(() => {
      const b = battles.get(key);
      if (b && b.status === 'waiting') {
        battles.delete(key);
        void message.channel
          .send(`⏳ O bafão entre <@${desafianteId}> e <@${alvoId}> expirou.`)
          .catch((error) => console.error('Erro ao avisar expiração do bafão:', error));
      }
    }, BATTLE_TIMEOUT);

    await message.reply(
      `🔥 **BAFÃO INICIADO!**\n\n` +
      `<@${alvoId}> foi desafiado por <@${desafianteId}>!\n` +
      `Aposta: **${cartaDesafiante.name}**\n\n` +
      `Para aceitar, use:\n` +
      `\`!aceitarbafao id_da_carta @${message.author.username}\``
    );

    return;
  }

  if (content.startsWith('!aceitarbafao')) {
    const parts = raw.split(/\s+/);
    if (parts.length < 3) {
      await message.reply('Uso: `!aceitarbafao id_da_carta @pessoa`');
      return;
    }

    const cartaIdAlvo = parts[1];
    const desafiante = message.mentions.users.first();

    if (!desafiante) {
      await message.reply('Você precisa mencionar o desafiante.');
      return;
    }

    const alvoId = message.author.id;
    const desafianteId = desafiante.id;

    const key = `${desafianteId}:${alvoId}`;
    const battle = battles.get(key);

    if (!battle) {
      await message.reply('Não existe bafão pendente com essa pessoa.');
      return;
    }

    // verifica carta do alvo
    const invAlvo = inventory.get(alvoId) || [];
    const cartaAlvo = invAlvo.find((c) => c.id === cartaIdAlvo);

    if (!cartaAlvo) {
      await message.reply('Você não tem essa carta para apostar.');
      return;
    }

    // completa batalha
    battle.cartaAlvo = cartaAlvo;
    battle.status = 'ready';

    // decide vencedor
    const winnerId =
      Math.random() < 0.5 ? desafianteId : alvoId;
    const loserId = winnerId === desafianteId ? alvoId : desafianteId;

    const cartaPerdida =
      loserId === desafianteId
        ? battle.cartaDesafiante
        : battle.cartaAlvo;

    // retira 1 cópia do perdedor
    const loserInv = inventory.get(loserId) || [];
    const idx = loserInv.findIndex((c) => c.id === cartaPerdida.id);
    if (idx !== -1) loserInv.splice(idx, 1);
    inventory.set(loserId, loserInv);

    // adiciona ao vencedor
    const winnerInv = inventory.get(winnerId) || [];
    winnerInv.push(cartaPerdida);
    inventory.set(winnerId, winnerInv);

    await saveInventory();

    battles.delete(key);

    await message.channel.send(
      `⚔️ **RAPELÔ ZÉ** ⚔️\n\n` +
      `🎉 **Vencedor:** <@${winnerId}>\n` +
      `😵 **otario kkkk:** <@${loserId}>\n\n` +
      `💳 Carta apostada: **${cartaPerdida.name}**\n` +
      `A carta foi transferida do perdedor para o vencedor!`
    );

    return;
  }

  // ---- COMANDO DROP ----
  if (content === 'as') {
    const now = Date.now();
    const lastUse = cooldowns.get(userId) || 0;
    const diff = now - lastUse;

    if (diff < COOLDOWN_MS) {
      const remaining = COOLDOWN_MS - diff;
      const minutes = Math.floor(remaining / 60000);
      const seconds = Math.floor((remaining % 60000) / 1000);
      await message.reply(
        `CALLLMA DESGRAÇAAA ainda faltam **${minutes}m ${seconds}s** pro próximo drop.`
      );
      return;
    }

    cooldowns.set(userId, now);

    try {
      // sorteia 3 cartas
      const ownedCardIds = new Set((inventory.get(userId) || []).map((card) => card.id));
      const options = drawDropCards(3, ownedCardIds);
      const sessionId = createSessionId();

      const { attachment } = await createDropImage(options);
      const cardList = formatDropCardList(options);
      const row = buildDropButtons(sessionId, options.length);

      const reply = await message.reply({
        content: `🎴 <@${userId}> está dropando cartas\n\n${cardList}\n\nEscolha uma carta abaixo:`,
        components: [row],
        files: [attachment],
      });

      sessions.set(sessionId, {
        kind: 'personal',
        userId,
        options,
        messageId: reply.id,
        createdAt: now,
      });
    } catch (error) {
      if (cooldowns.get(userId) === now) {
        if (lastUse === 0) cooldowns.delete(userId);
        else cooldowns.set(userId, lastUse);
      }

      console.error(`Erro ao processar drop de ${userId}; cooldown devolvido:`, error);
      try {
        await message.reply('Não consegui enviar seu drop por uma falha de conexão. Seu cooldown foi devolvido; tenta novamente.');
      } catch (replyError) {
        console.error('Também não foi possível avisar o usuário sobre a falha do drop:', replyError);
      }
    }
    return;
  }


  if (content === '!daily' || content === '!caixa') {
  const today = getSaoPauloDateKey();
  const last = dailyClaims.get(userId);

  if (last === today) {
    await message.reply('📦 Você já abriu a caixa de hoje paizao. Volta amanhã.');
    return;
  }

  const jackpotCard = findCardById(DAILY_JACKPOT_CARD_ID);
  const exodiaParts = EXODIA_PART_IDS.map((cardId) => findCardById(cardId));
  const regularCards = getDailyRegularCards();

  if (!jackpotCard || exodiaParts.some((card) => !card) || regularCards.length === 0) {
    await message.reply('Erro: carta(s) da caixa diária não configurada(s).');
    return;
  }

  const inv = inventory.get(userId) || [];
  const ownedCardIds = new Set(inv.map((card) => card.id));
  const missingExodiaParts = exodiaParts.filter(
    (card): card is Card => card !== undefined && !ownedCardIds.has(card.id)
  );

  const roll = Math.random();
  let won: Card;
  if (roll < DAILY_EXODIA_CHANCE) {
    won = missingExodiaParts.length > 0
      ? missingExodiaParts[Math.floor(Math.random() * missingExodiaParts.length)]!
      : drawUniqueCards(1, regularCards, ownedCardIds)[0];
  } else if (roll < DAILY_EXODIA_CHANCE + DAILY_JACKPOT_CHANCE) {
    won = jackpotCard;
  } else {
    won = drawUniqueCards(1, regularCards, ownedCardIds)[0];
  }

  // adiciona direto no inventário
  inv.push(won);
  inventory.set(userId, inv);

  // marca claim do dia e persiste tudo
  dailyClaims.set(userId, today);
  await saveInventory();
  await saveDailyClaims();

  const meta = getRarityMeta(won);

  await message.reply(
    `🎁 **Caixa diária aberta!**\n` +
    `Você ganhou: **${won.name}** — ${meta.label}\n` +
    `Agora você tem **${inv.length}** carta(s) no inventário.`
  );
  return;
}

  // ---- COMANDO ÁLBUM ----
  if (content === '!album' || content.startsWith('!album ')) {
    const filter = parseAlbumFilter(raw.split(/\s+/)[1]);
    const displayName = message.member?.displayName || message.author.displayName;
    const loadingReply = await message.reply('📖 Montando seu álbum...');
    try {
      const album = await buildAlbumPage(userId, displayName, 1, filter);
      await loadingReply.edit(album.payload);
      prewarmAdjacentAlbumPage(userId, displayName, album.page, album.totalPages, filter);
    } catch (error) {
      console.error(`Erro ao montar álbum de ${userId}:`, error);
      await loadingReply.edit('Não consegui montar seu álbum agora. Tenta novamente em instantes.');
    }
    return;
  }

  // ---- COMANDO INVENTÁRIO ----
    if (content.startsWith('!inv')) {
    const userInventory = inventory.get(userId) || [];
    console.log(userInventory);
    if (userInventory.length === 0) {
      await message.reply('📦 Seu inventário ta vazio, pae.');
      return;
    }

    const parts = raw.split(/\s+/);
    let filter = 'all';

    if (parts.length >= 2) {
      const arg = parts[1].toLowerCase();

      if (arg === 'comuns' || arg === 'comum') filter = 'comum';
      if (arg === 'raros' || arg === 'raro') filter = 'raro';
      if (arg === 'epicos' || arg === 'epico') filter = 'epico';
      if (arg === 'lendarios' || arg === 'lendario') filter = 'lendario';
      if (arg === 'supremos' || arg === 'supremo') filter = 'supremo';
      if (arg === 'time' || arg === 'times') filter = 'times';
      if (arg === 'monkey' || arg === 'monkeys') filter = 'monkeys';
      if (arg === 'miticas' || arg === 'mitica' || arg === 'miticos' || arg === 'mitico') filter = 'mitico';
    }

    const payload = buildInventoryPage(userId, 1, filter);
    await message.reply(payload);
    return;
  }

  if (content === '!comandos') {
    await message.reply(
      '**📜 GUIA DE COMANDOS DO MIRBOT:**\n\n' +
      '🎴 **Dropar cartas**\n' +
      '→ `as`\n' +
      'Dropa uma leva de 3 cartas.\n\n' +

      '✨ **Drop especial automático**\n' +
      'Duas vezes ao dia, o bot oferece uma carta lendária, uma suprema e uma mítica.\n' +
      'A primeira escolha encerra o drop inteiro; sem coleta, ele expira em 5 minutos.\n\n' +

      '📦 **Inventário**\n' +
      '→ `!inv`\n' +
      'Mostra todas as suas cartas com paginação.\n\n' +
      '→ `!inv raros`, `!inv epicos`, `!inv lendarios`, `!inv comuns`\n' +
      'Filtra o inventário por raridade.\n\n' +

      '→ `!inv monkeys` ou `!inv times`\n' +
      'Mostra somente as cartas de uma das coleções do evento.\n\n' +
      '📖 **Álbum**\n' +
      '→ `!album`\n' +
      'Mostra sua coleção visual, incluindo as cartas que ainda faltam.\n\n' +
      '→ `!album raras`, `!album epicas`, `!album lendarias`\n' +
      'Abre o álbum já filtrado pela raridade.\n\n' +
      '→ `!card <número ou id>`\n' +
      'Mostra uma carta usando a posição no inventário ou o ID dela.\n\n' +

      '⚡ **Fusões**\n' +
      '→ `!fusao exodia`\n' +
      'Requer as cinco partes, preserva todas elas e invoca o Exodia.\n\n' +
      '→ `!fusao charmander` ou `!fusao charmeleon`\n' +
      'Requer três cópias pela linha do Charizard e preserva todas elas.\n\n' +
      '→ `!fusao gastly` ou `!fusao haunter`\n' +
      'Requer três cópias pela linha do Gengar e preserva todas elas.\n\n' +

      '→ `!fusao monkeys`\n' +
      'Requer os dez Monkeys, preserva todos e entrega uma parte aleatória do Exodia.\n\n' +

      '→ `!fusao times`\n' +
      'Requer os nove Times, preserva todos e entrega Charmeleon ou Haunter.\n\n' +

      '🔁 **Cartas Repetidas**\n' +
      '→ `!repetidas`\n' +
      'Mostra todas as cartas que você tem duplicadas, com paginação.\n\n' +

      '⚔️ **Batalha / Bafão**\n' +
      '→ `!bafao @usuario <id_da_carta>`\n' +
      'Desafia alguém para um X1 valendo cartas.\n\n' +
      '→ `!aceitarbafao <id_da_carta> @usuario`\n' +
      'Aceita o desafio e inicia a batalha (50/50). O vencedor leva a carta apostada.\n\n' 
    );
    return;
  }

  if (content === '!fusao' || content.startsWith('!fusao ')) {
    const recipeId = raw.split(/\s+/).slice(1).join(' ').trim();
    if (!recipeId) {
      const options = fusionRecipes.map((recipe) => recipe.id).join(', ');
      await message.reply(`Uso: \`!fusao <nome>\`. Fusões disponíveis: **${options}**.`);
      return;
    }

    const recipe = findFusionRecipe(recipeId);
    if (!recipe) {
      const options = fusionRecipes.map((item) => item.id).join(', ');
      await message.reply(`Essa fusão não existe. Fusões disponíveis: **${options}**.`);
      return;
    }

    if (activeFusionUsers.has(userId)) {
      await message.reply('Sua fusão já está em andamento. Segura a emoção aí 👹');
      return;
    }

    activeFusionUsers.add(userId);
    try {
      const previousInventory = inventory.get(userId) || [];
      const result = fuseCards(previousInventory, recipe);

      if (!result.success) {
        const missingCounts = new Map<string, number>();
        for (const id of result.missingIds) {
          missingCounts.set(id, (missingCounts.get(id) || 0) + 1);
        }

        const missingCards = [...missingCounts].map(([id, count]) => {
          const card = findCardById(id);
          return `• ${count}x ${card?.name || id} [\`${id}\`]`;
        });

        await message.reply(
          `Você ainda não pode fazer a fusão **${recipe.name}**. Faltam:\n${missingCards.join('\n')}`
        );
        return;
      }

      inventory.set(userId, result.inventory);
      const saved = await saveInventory();
      if (!saved) {
        inventory.set(userId, previousInventory);
        await message.reply(
          'A fusão falhou ao salvar o inventário. Seu inventário não foi alterado; tente novamente.'
        );
        return;
      }

      const embed = new EmbedBuilder()
        .setTitle('🔥 FUSÃO CONCLUÍDA! 🔥')
        .setDescription(
          `${recipe.completionText}\n\n<@${userId}> recebeu **${result.card.name}**!`
        )
        .setImage(getFusionAnimationUrl(recipe, result.card))
        .setColor('#00fdf0');

      await message.reply({ embeds: [embed] });
    } finally {
      activeFusionUsers.delete(userId);
    }
    return;
  }

   if (content === '!card' || content.startsWith('!card ')) {
    const parts = raw.split(/\s+/);
    if (parts.length < 2) {
      await message.reply('Uso: `!card <número ou id da carta>`');
      return;
    }

    const userInventory = inventory.get(userId) || [];
    if (userInventory.length === 0) {
      await message.reply('Você não tem nenhuma carta no inventário ainda.');
      return;
    }

    const reference = parts[1].toLowerCase();
    const numericReference = /^\d+$/.test(reference);
    const position = numericReference
      ? Number(reference) - 1
      : userInventory.findIndex((item) => item.id.toLowerCase() === reference);

    if (position < 0 || position >= userInventory.length) {
      const errorMessage = numericReference
        ? `Você só tem **${userInventory.length}** carta(s).`
        : `Você não tem nenhuma carta com o ID \`${reference}\`.`;
      await message.reply(errorMessage);
      return;
    }

    const card = userInventory[position];
    const meta = getRarityMeta(card);

    const embed = new EmbedBuilder()
      .setTitle(`${card.name} — ${meta.label}`)
      .setImage(card.imageUrl)
      .setColor(meta.color)
      .setFooter({ text: `Posição no inventário: ${position + 1} • ID: ${card.id}` });

    if (meta.borderStyle) {
      const framedCard = await renderDropImage([card]);
      const fileName = `${card.id}_${Date.now()}.png`;
      const attachment = new AttachmentBuilder(framedCard, { name: fileName });
      embed.setImage(`attachment://${fileName}`);
      await message.reply({ embeds: [embed], files: [attachment] });
    } else {
      await message.reply({ embeds: [embed] });
    }
    return;
  }
}

client.on(Events.MessageCreate, (message) => {
  if (message.author.bot || !message.inGuild()) return;

  void handleMessage(message).catch((error) => {
    console.error(`Erro ao processar mensagem ${message.id}:`, error);
  });
});

// ---- HANDLER DOS BOTÕES ----
async function handleInteraction(interaction: Interaction) {
  if (interaction.isStringSelectMenu() && interaction.customId.startsWith('album-filter:')) {
    const [, ownerId] = interaction.customId.split(':');
    if (interaction.user.id !== ownerId) {
      await interaction.reply({
        content: 'Esse álbum não é seu, paizão 😅',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const selectedFilter = interaction.values[0];
    const filter = selectedFilter && isAlbumFilter(selectedFilter) ? selectedFilter : 'all';
    await interaction.deferUpdate();
    try {
      const album = await buildAlbumPage(ownerId, interaction.user.displayName, 1, filter);
      await interaction.editReply({ ...album.payload, attachments: [] });
      prewarmAdjacentAlbumPage(
        ownerId,
        interaction.user.displayName,
        album.page,
        album.totalPages,
        filter
      );
    } catch (error) {
      console.error('Erro ao filtrar álbum:', error);
      await interaction.editReply({
        content: 'Não consegui montar essa página do álbum agora. Tenta novamente em instantes.',
        components: [],
        attachments: [],
      });
    }
    return;
  }

  if (!interaction.isButton()) return;

  const parts = interaction.customId.split(':');
  const prefix = parts[0];

  if (prefix === 'album') {
    const [, ownerId, pageStr, filterValue, action] = parts;
    if (interaction.user.id !== ownerId) {
      await interaction.reply({
        content: 'Esse álbum não é seu, paizão 😅',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const currentPage = Number.parseInt(pageStr, 10) || 1;
    const filter = isAlbumFilter(filterValue) ? filterValue : 'all';
    let newPage = currentPage;
    if (action === 'first') newPage = 1;
    if (action === 'prev') newPage = currentPage - 1;
    if (action === 'next') newPage = currentPage + 1;
    if (action === 'last') newPage = Number.MAX_SAFE_INTEGER;

    await interaction.deferUpdate();
    try {
      const album = await buildAlbumPage(ownerId, interaction.user.displayName, newPage, filter);
      await interaction.editReply({ ...album.payload, attachments: [] });
      prewarmAdjacentAlbumPage(
        ownerId,
        interaction.user.displayName,
        album.page,
        album.totalPages,
        filter
      );
    } catch (error) {
      console.error('Erro ao trocar página do álbum:', error);
      await interaction.editReply({
        content: 'Não consegui montar essa página do álbum agora. Tenta novamente em instantes.',
        components: [],
        attachments: [],
      });
    }
    return;
  }

  if (prefix === 'repeat') {
  const [, ownerId, pageStr, action] = parts;

  if (interaction.user.id !== ownerId) {
    return interaction.reply({
      content: 'Essas repetidas não são suas, pai 😂',
      ephemeral: true
    });
  }

  const userInventory = inventory.get(ownerId) || [];
  if (userInventory.length === 0) {
    return interaction.update({
      content: '🔁 Você não tem cartas repetidas.',
      components: []
    });
  }

  // descobrir total de repetidas (pois a paginação depende disso)
  const map = new Map<string, RepeatedCard>();
  for (const card of userInventory) {
    const entry = map.get(card.id) || { card, count: 0 };
    entry.count += 1;
    map.set(card.id, entry);
  }
  const repetidas = [...map.values()].filter((e) => e.count > 1);
  const total = repetidas.length;
  const totalPages = Math.max(1, Math.ceil(total / REPEAT_PAGE_SIZE));

  const currentPage = parseInt(pageStr, 10);
  let newPage = currentPage;

  switch (action) {
    case 'first':
      newPage = 1;
      break;
    case 'prev':
      newPage = Math.max(1, currentPage - 1);
      break;
    case 'next':
      newPage = Math.min(totalPages, currentPage + 1);
      break;
    case 'last':
      newPage = totalPages;
      break;
  }

  const payload = buildRepeatPage(ownerId, newPage);

  try {
    await interaction.update(payload);
  } catch (err) {
    console.error('Erro ao atualizar página repetidas:', err);
  }

  return;
}

  // 1) PAGINAÇÃO DO INVENTÁRIO
  if (prefix === 'inv') {
    const [, ownerId, pageStr, filter, action] = parts;
    
    // só o dono navega no inventário
    if (interaction.user.id !== ownerId) {
      try {
        await interaction.reply({
          content: 'Esse inventário não é seu, paizão 😅',
          ephemeral: true,
        });
      } catch (err) {
        console.error('Erro ao responder inventário de outro usuário:', err);
      }
      return;
    }

    const userInventory = inventory.get(ownerId) || [];
    if (userInventory.length === 0) {
      try {
        await interaction.update({
          content: '📦 Seu inventário está vazio, pae.',
          components: [],
        });
      } catch (err) {
        console.error('Erro ao atualizar inventário vazio:', err);
      }
      return;
    }

    const filtered = userInventory.filter((card) => matchesInventoryFilter(card, filter));

    const totalFiltered = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalFiltered / PAGE_SIZE));
    const currentPage = parseInt(pageStr, 10) || 1;

    let newPage = currentPage;
    switch (action) {
      case 'first':
        newPage = 1;
        break;
      case 'prev':
        newPage = Math.max(1, currentPage - 1);
        break;
      case 'next':
        newPage = Math.min(totalPages, currentPage + 1);
        break;
      case 'last':
        newPage = totalPages;
        break;
      default:
        break;
    }

    const payload = buildInventoryPage(ownerId, newPage, filter);
    try {
      await interaction.update(payload);
    } catch (err) {
      console.error('Erro ao atualizar página do inventário:', err);
    }

    return;
  }

  // 2) ESCOLHA DE CARTA DO DROP
  if (prefix !== 'card') return;

  const [, sessionId, idxStr] = parts;

  const session = sessions.get(sessionId);
  if (!session) {
    await interaction.reply({
      content: 'Sessão expirada ou inválida.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (session.expiresAt !== undefined && Date.now() >= session.expiresAt) {
    sessions.delete(sessionId);
    await interaction.reply({
      content: 'Esse drop já expirou.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Drops pessoais continuam exclusivos; o automático é aberto ao servidor.
  if (session.kind === 'personal' && interaction.user.id !== session.userId) {
    await interaction.reply({
      content: 'Tá tentano roubar carta do zótro safado? Pode não, pai.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const idx = Number(idxStr);
  const chosen = session.options[idx];

  if (!chosen) {
    await interaction.reply({
      content: 'Opção de carta inválida.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // A remoção síncrona garante que dois cliques simultâneos não ganhem cartas.
  sessions.delete(sessionId);
  const claimUserId = session.kind === 'automatic' ? interaction.user.id : session.userId!;
  if (session.kind === 'automatic') await interaction.deferUpdate();

  const previousInventory = inventory.get(claimUserId) || [];
  const userInventory = [...previousInventory, chosen];
  inventory.set(claimUserId, userInventory);
  const saved = await saveInventory();
  if (!saved) {
    inventory.set(claimUserId, previousInventory);
    if (session.expiresAt === undefined || Date.now() < session.expiresAt) {
      sessions.set(sessionId, session);
    }
    const failureMessage = 'Não consegui salvar essa carta. O drop continua disponível; tente novamente.';
    if (session.kind === 'automatic') {
      await interaction.followUp({ content: failureMessage, flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ content: failureMessage, flags: MessageFlags.Ephemeral });
    }
    return;
  }

  // desabilita botões
  const disabledRow = buildDropButtons(sessionId, session.options.length, true);
  if (session.kind === 'automatic') {
    await interaction.editReply({
      content: automaticDropContent(
        session.options,
        `🎉 <@${claimUserId}> coletou **${chosen.name}**. O drop foi encerrado.`
      ),
      components: [disabledRow],
    });
    await interaction.followUp({
      content: `Você coletou **${chosen.name}**! Agora tem **${userInventory.length}** carta(s).`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  try {
    await interaction.message.edit({ components: [disabledRow] });
  } catch (error) {
    console.error('Erro ao desabilitar botões:', error);
  }
  await interaction.reply({
    content: `Você escolheu: **${chosen.name}** 🎉\nAgora você tem **${
      userInventory.length
    }** carta(s) no inventário. Digita !card ${userInventory.length} pra ver sua nova cartinha`,
    flags: MessageFlags.Ephemeral,
  });
}

client.on(Events.InteractionCreate, (interaction) => {
  void handleInteraction(interaction).catch((error) => {
    console.error(`Erro ao processar interação ${interaction.id}:`, error);
  });
});

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}

async function writeJsonAtomically(filePath: string, value: unknown): Promise<void> {
  const temporaryPath = `${filePath}.tmp`;
  await fs.writeFile(temporaryPath, JSON.stringify(value, null, 2), 'utf8');
  await fs.rename(temporaryPath, filePath);
}

const token = process.env.DISCORD_TOKEN;
if (!token) {
  throw new Error('A variável de ambiente DISCORD_TOKEN não foi definida.');
}

await loadInventory();
await loadDailyClaims();
await loadAutomaticDropState();
await client.login(token);
