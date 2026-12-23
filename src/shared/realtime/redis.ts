import Redis from "ioredis";

/**
 * Redis (Upstash) connections.
 *  - pub: commands (location cache) + socket.io adapter publishing
 *  - sub: socket.io adapter subscriptions (a subscribed connection can run nothing else)
 */
let pubClient: Redis | null = null;
let subClient: Redis | null = null;

const CONNECT_TIMEOUT_MS = 10000;

export const connectRedis = async (
  url: string,
  tag: string
): Promise<{ pub: Redis; sub: Redis }> => {
  if (pubClient && subClient) {
    return { pub: pubClient, sub: subClient };
  }

  // rediss:// URLs (Upstash) turn TLS on automatically.
  const pub = new Redis(url, {
    lazyConnect: true,
    connectTimeout: CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest: 3,
  });
  const sub = pub.duplicate();

  for (const [name, client] of [
    ["pub", pub],
    ["sub", sub],
  ] as const) {
    client.on("error", (error: Error) => {
      console.error(`${tag} Redis ${name} error:`, error.message);
    });
  }

  await Promise.all([pub.connect(), sub.connect()]);
  await pub.ping();

  pubClient = pub;
  subClient = sub;
  console.log(`${tag} Redis connected`);
  return { pub, sub };
};

/** Command client, or null before connectRedis() (e.g. seed scripts). */
export const getRedis = (): Redis | null => pubClient;

export const closeRedis = async (): Promise<void> => {
  const clients = [pubClient, subClient].filter(Boolean) as Redis[];
  pubClient = null;
  subClient = null;
  await Promise.allSettled(clients.map((c) => c.quit()));
};
