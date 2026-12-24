/**
 * Public name servers that also accept TCP on 443 and 853. No server of ours.
 * Quad9 comes last: it closes an idle connection within seconds, so it cannot
 * play a part that needs a connection to stay open.
 */
const PUBLIC_SERVERS = [
  { ip: "1.1.1.1", name: "one.one.one.one" },
  { ip: "8.8.8.8", name: "dns.google" },
  { ip: "1.0.0.1", name: "one.one.one.one" },
  { ip: "8.8.4.4", name: "dns.google" },
  { ip: "9.9.9.9", name: "dns.quad9.net" },
  { ip: "149.112.112.112", name: "dns.quad9.net" },
];

/** Processes that keep a hosted runner in touch with GitHub. lsof may cut a name to 9 letters. */
const RUNNER_PROCESS = /^(Runner\.|hosted-co|provision|provjobd)/;

/** Ports the lockdown leaves closed on the relay, in the order of preference. */
const OTHER_PORTS = [853, 53, 80];

/**
 * What each public server answers on this network, asked all at once. Servers
 * this Mac already uses for DNS are left out: the helper holds those to the DNS
 * ports, which would change what the test may expect of them.
 */
export function probeServers(systemResolvers, { tcpAnswers, dnsAnswers }) {
  const free = PUBLIC_SERVERS.filter(({ ip }) => !systemResolvers.includes(ip));
  return Promise.all(
    free.map(async ({ ip, name }) => {
      const [https, dns, ...others] = await Promise.all([
        tcpAnswers(ip, 443),
        dnsAnswers(ip),
        ...OTHER_PORTS.map((port) => tcpAnswers(ip, port)),
      ]);
      return { ip, name, https, dns, otherPort: OTHER_PORTS.find((_, at) => others[at]) };
    })
  );
}

/**
 * One server for each part of the rules, or none when this network has no fit
 * one: then only the checks of that part are lost. The blocked server has
 * another name than the allowed one, because the app allows all addresses of a
 * name.
 */
export function chooseTargets(servers) {
  const left = servers.filter(({ https }) => https);
  const take = (fits) => {
    const at = left.findIndex(fits);
    return at < 0 ? undefined : left.splice(at, 1)[0];
  };
  const allowed = take(() => true);
  const blocked = take(({ name }) => name !== allowed.name);
  const dnsOnly = take(({ dns }) => dns);
  const relay = take(({ otherPort }) => otherPort);
  return { allowed, blocked, dnsOnly, relay };
}

/** IPv4 name servers from `scutil --dns`. */
export function parseResolvers(text) {
  const found = [...text.matchAll(/nameserver\[\d+\]\s*:\s*(\d+\.\d+\.\d+\.\d+)\s*$/gm)];
  return [...new Set(found.map(([, ip]) => ip))];
}

/**
 * Remote IPv4 addresses the runner's own processes are connected to, from
 * `lsof -nP -iTCP -sTCP:ESTABLISHED -Fcn`. They go on the allow list, so the
 * job keeps reporting to GitHub while the lockdown is on.
 */
export function parseRunnerPeers(text) {
  const peers = new Set();
  let command = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("c")) command = line.slice(1);
    const remote = line.match(/^n.*->(\d+\.\d+\.\d+\.\d+):\d+$/)?.[1];
    if (remote && !remote.startsWith("127.") && RUNNER_PROCESS.test(command)) peers.add(remote);
  }
  return [...peers];
}
