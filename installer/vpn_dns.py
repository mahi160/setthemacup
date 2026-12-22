"""Split DNS for regional sites. Only publish IPv4 answers after the tunnel covers them.

bin/vpn starts this on 127.0.0.1:53 and points the system's split DNS for the given
domains at it once it prints "resolver ready".
"""
import asyncio
from contextlib import ExitStack
import ipaddress
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile

import dns.asyncquery
import dns.message
import dns.rdatatype as rr


class Policy:
    def __init__(self, domains):
        # Each domain covers its subdomains
        self.domains = set(domains.lower().split())

    def matches(self, name):
        name = name.lower().rstrip('.')
        while name:
            if name in self.domains:
                return True
            name = name.partition('.')[2]
        return False


class Routes:
    def __init__(self, interface, swan, config):
        self.interface = interface
        self.swan = swan
        self.config = config
        self.children = {}
        # Every address routed this session, so heal() can restore routes after a
        # reconnect or a dropped child SA: cached DNS answers never reach us again.
        self.known = set()
        # The gateway's own addresses: routing one into the tunnel kills the tunnel
        self.gateway = set()
        self.lock = asyncio.Lock()

    def covered(self, address):
        if sys.platform == 'linux':
            result = subprocess.run(['ip', '-4', 'route', 'get', address], capture_output=True, text=True)
            return f' dev {self.interface} ' in f' {result.stdout.strip()} '
        result = subprocess.run(['/sbin/route', '-n', 'get', address], capture_output=True, text=True)
        return any(line.split() == ['interface:', self.interface] for line in result.stdout.splitlines())

    def install(self, address, name=''):
        if self.covered(address):
            return
        self.add(address)
        if address not in self.known:
            self.known.add(address)
            # bin/vpn passes these to the next helper after a reconnect (see restore)
            print('vpn: routed', address, 'for', name or '?', flush=True)

    def restore(self, routed, policy):
        """Addresses routed before a reconnect or a change of regional sites ("ip=name"):
        keep those still covered for heal(), drop those of sites switched off"""
        for item in routed.split():
            address, _, name = item.partition('=')
            if address in self.gateway:
                continue
            if not name or name == '?' or policy.matches(name):
                self.known.add(address)
            elif self.covered(address) and not self.swan:
                # IPsec keeps it until the next reconnect: deleting any child SA makes the
                # FortiGate intercept the whole tunnel (its own certificate) until a new
                # child is created. Not in known, so a reconnect drops it
                self.remove(address)
                print('vpn: unrouted', address, 'for', name, flush=True)

    def remove(self, address):
        if sys.platform == 'linux':
            subprocess.run(['ip', 'route', 'del', address + '/32', 'dev', self.interface])
        else:
            subprocess.run(['/sbin/route', '-qn', 'delete', '-host', address, '-interface', self.interface])

    def add(self, address):
        ip = ipaddress.IPv4Address(address)
        if address in self.gateway:
            raise ValueError('VPN gateway address')
        if not ip.is_global or ip.is_multicast:
            raise ValueError('destination outside configured routes')
        if not self.swan:
            # PPP interface routes disappear with the link.
            if sys.platform == 'linux':
                subprocess.run(['ip', 'route', 'add', address + '/32', 'dev', self.interface], check=True)
            else:
                subprocess.run(['/sbin/route', '-qn', 'add', '-host', address, '-interface', self.interface], check=True)
        else:
            # A utun route alone cannot extend an IKEv2 traffic selector. Reuse
            # the authenticated IKE SA; never reload or save its credentials.
            child = f'host-{int(ip)}'
            self.children[child] = f'''{child} {{
                local_ts = dynamic
                remote_ts = {address}/32
                esp_proposals = aes128-sha256-ecp384,aes256-sha256-ecp384
                rekey_time = 43200s
                dpd_action = clear
            }}'''
            # Ubuntu's AppArmor profile allows only the existing root-only runtime path.
            if sys.platform == 'linux':
                path = Path(os.environ['STRONGSWAN_CONF']).with_name('swanctl.conf')
                config_file = path.open('x')
            else:
                config_file = tempfile.NamedTemporaryFile(mode='w', delete=False)
            with ExitStack() as stack:
                stack.callback(os.unlink, config_file.name)
                with config_file as file:
                    file.write(self.config.replace('children {', 'children {\n' + '\n'.join(self.children.values())))
                subprocess.run([self.swan, '--load-conns', '--file', file.name], check=True, stdout=subprocess.DEVNULL, timeout=5)
            try:
                # The gateway sometimes takes over 5 s; the child can still land after a timeout
                subprocess.run([self.swan, '--initiate', '--child', child, '--timeout', '15'], check=True, stdout=subprocess.DEVNULL, timeout=20)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                if not self.covered(address):
                    raise
        if not self.covered(address):
            raise RuntimeError('VPN route missing')

    async def ensure(self, address, name=''):
        async with self.lock:
            await asyncio.to_thread(self.install, address, name)

    async def heal(self):
        for address in sorted(self.known):
            try:
                await self.ensure(address)
            except Exception as exc:
                print('vpn: route', address, 'failed:', type(exc).__name__, flush=True)


async def first_answer(query, servers):
    # The VPN's DNS is far away (~400 ms) and sometimes stalls for seconds: ask every
    # server at once and take the first answer.
    async def ask(server):
        response, _ = await dns.asyncquery.udp_with_fallback(query, server, timeout=4)
        return response

    tasks = [asyncio.create_task(ask(server)) for server in servers]
    try:
        for task in asyncio.as_completed(tasks):
            try:
                return await task
            except (OSError, dns.exception.DNSException):
                continue
        raise RuntimeError('no DNS server answered')
    finally:
        for task in tasks:
            task.cancel()


async def answer(query, policy, vpn, routes):
    if query.opcode() != dns.opcode.QUERY or len(query.question) != 1:
        raise ValueError('expected one DNS question')
    question = query.question[0]
    # Never relay unrelated traffic to another DNS proxy (it may forward back to us).
    if not policy.matches(question.name.to_text()):
        response = dns.message.make_response(query)
        response.set_rcode(dns.rcode.REFUSED)
        return response
    # Both tunnels carry IPv4 only. Don't let Happy Eyeballs or HTTPS hints bypass them.
    if question.rdtype in (rr.AAAA, rr.HTTPS, rr.SVCB):
        return dns.message.make_response(query)
    response = await first_answer(query, vpn)
    if question.rdtype == rr.A:
        final = response.resolve_chaining().answer
        if final is not None:
            for record in final:
                await routes.ensure(record.address, question.name.to_text().rstrip('.').lower())
        elif any(item.rdtype == rr.A for item in response.answer):
            raise ValueError('unresolved DNS chain')
    return response


async def main(interface, domains, vpn, swan, gateway, routed=''):
    policy = Policy(domains)
    routes = Routes(interface, swan, sys.stdin.read())
    # The policy matches the gateway's name too (vpn.example.in). Resolved before our
    # split DNS exists, so this is the public address the tunnel runs over.
    routes.gateway = {info[4][0] for info in socket.getaddrinfo(gateway, None, socket.AF_INET)}
    # Addresses routed before a reconnect or a change of regional sites
    await asyncio.to_thread(routes.restore, routed, policy)
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    loop.add_signal_handler(signal.SIGTERM, stop.set)

    slots = asyncio.Semaphore(24)

    async def resolve(data, tcp=False):
        query = dns.message.from_wire(data)
        try:
            async with slots:
                response = await answer(query, policy, vpn.split(), routes)
        except Exception as exc:
            print('vpn: DNS or route failed:', type(exc).__name__, exc, flush=True)
            response = dns.message.make_response(query)
            response.set_rcode(dns.rcode.SERVFAIL)
        return response.to_wire(max_size=65535 if tcp else max(512, query.payload), prefer_truncation=True)

    class UDP(asyncio.DatagramProtocol):
        def datagram_received(self, data, peer):
            if not slots.locked():
                asyncio.create_task(self.reply(data, peer))

        async def reply(self, data, peer):
            try:
                udp.sendto(await resolve(data), peer)
            except dns.exception.DNSException:
                pass

    async def tcp(reader, writer):
        try:
            async with asyncio.timeout(15):
                size = int.from_bytes(await reader.readexactly(2), 'big')
                data = await resolve(await reader.readexactly(size), True)
                writer.write(len(data).to_bytes(2, 'big') + data)
                await writer.drain()
        except (EOFError, OSError, dns.exception.DNSException):
            pass
        finally:
            writer.close()

    udp, _ = await loop.create_datagram_endpoint(UDP, local_addr=('127.0.0.1', 53))
    async with await asyncio.start_server(tcp, '127.0.0.1', 53):
        print(f'vpn: resolver ready {os.getpid()}', flush=True)

        async def heal():
            while True:
                await routes.heal()
                await asyncio.sleep(10)

        healer = asyncio.create_task(heal())
        await stop.wait()
        healer.cancel()
    udp.close()


if __name__ == '__main__':
    asyncio.run(main(*sys.argv[1:]))
