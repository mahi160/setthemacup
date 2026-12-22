import asyncio
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import dns.message
import dns.rrset

from vpn_dns import Policy, Routes, answer

SITES = 'example.net example.eu example.au'


class SplitDNS(unittest.IsolatedAsyncioTestCase):
    def test_policy_covers_listed_domains_and_subdomains(self):
        policy = Policy('Example.net example.eu')
        for name in ('example.net', 'a.b.EXAMPLE.net.', 'livepolls.example.eu'):
            self.assertTrue(policy.matches(name))
        for name in ('notexample.net', 'example.com', 'example.eu.other.com', 'example.net.other.com'):
            self.assertFalse(policy.matches(name))

    def test_subdomain_alone_leaves_its_parent_and_siblings_out(self):
        policy = Policy('www.example.org')
        self.assertTrue(policy.matches('www.example.org'))
        self.assertTrue(policy.matches('a.www.example.org'))
        self.assertFalse(policy.matches('example.org'))
        self.assertFalse(policy.matches('eu.example.org'))

    async def test_split(self):
        policy = Policy(SITES)
        routes = Routes('ppp1', '', '')
        events = []

        async def upstream(query, server, timeout):
            events.append(server)
            response = dns.message.make_response(query)
            response.answer.extend([
                dns.rrset.from_text(query.question[0].name, 60, 'IN', 'CNAME', 'cdn.test.'),
                dns.rrset.from_text('cdn.test.', 60, 'IN', 'A', '1.1.1.1'),
            ])
            return dns.message.from_wire(response.to_wire()), False

        def route(args, **kwargs):
            if 'add' in args:
                events.append('routed')
            interface = 'ppp1' if 'routed' in events else 'en0'
            output = f'1.1.1.1 dev {interface}' if args[0] == 'ip' else f'interface: {interface}'
            return subprocess.CompletedProcess(args, 0, stdout=output)

        async def lookup(host, kind='A'):
            return await answer(dns.message.make_query(host, kind), policy, ['vpn'], routes)

        with patch('dns.asyncquery.udp_with_fallback', upstream), patch('subprocess.run', route):
            self.assertEqual((await lookup('other.org')).rcode(), dns.rcode.REFUSED)
            self.assertEqual(events, [])
            for kind in ('AAAA', 'HTTPS', 'SVCB'):
                self.assertFalse((await lookup('app.example.eu', kind)).answer)
            self.assertTrue((await lookup('app.example.eu')).answer)
            self.assertEqual(events, ['vpn', 'routed'])

    async def test_no_direct_fallback_when_gateway_refuses_child(self):
        query = dns.message.make_query('app.example.au', 'A')
        response = dns.message.make_response(query)
        response.answer.append(dns.rrset.from_text('app.example.au.', 60, 'IN', 'A', '1.1.1.1'))
        routes = Routes('utun5', 'swanctl', 'children {\n}')
        runtime = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, STRONGSWAN_CONF=str(Path(runtime) / 'strongswan.conf')))
        with patch('dns.asyncquery.udp_with_fallback', return_value=(dns.message.from_wire(response.to_wire()), False)), patch('subprocess.run') as run:
            run.side_effect = [subprocess.CompletedProcess([], 0, stdout='interface: en0'),
                               subprocess.CompletedProcess([], 0), subprocess.CalledProcessError(1, 'swanctl'),
                               subprocess.CompletedProcess([], 0, stdout='interface: en0')]
            with self.assertRaises(subprocess.CalledProcessError):
                await answer(query, Policy(SITES), ['vpn'], routes)
        self.assertFalse((Path(runtime) / 'swanctl.conf').exists())

    async def test_one_stalled_dns_server_does_not_fail_the_lookup(self):
        query = dns.message.make_query('app.example.eu', 'TXT')

        async def upstream(q, server, timeout):
            if server == 'stalled':
                await asyncio.sleep(timeout)
                raise dns.exception.Timeout
            return dns.message.make_response(q), False

        # The client gives up long before a stalled server's timeout
        with patch('dns.asyncquery.udp_with_fallback', upstream):
            async with asyncio.timeout(1):
                response = await answer(query, Policy(SITES), ['stalled', 'ok'], Routes('ppp1', '', ''))
        self.assertEqual(response.rcode(), dns.rcode.NOERROR)

    async def test_slow_child_that_lands_after_timeout_still_answers(self):
        query = dns.message.make_query('app.example.au', 'A')
        response = dns.message.make_response(query)
        response.answer.append(dns.rrset.from_text('app.example.au.', 60, 'IN', 'A', '1.1.1.1'))
        routes = Routes('utun5', 'swanctl', 'children {\n}')
        runtime = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, STRONGSWAN_CONF=str(Path(runtime) / 'strongswan.conf')))
        with patch('dns.asyncquery.udp_with_fallback', return_value=(dns.message.from_wire(response.to_wire()), False)), patch('subprocess.run') as run:
            run.side_effect = [subprocess.CompletedProcess([], 0, stdout='interface: en0'),
                               subprocess.CompletedProcess([], 0), subprocess.TimeoutExpired('swanctl', 20),
                               subprocess.CompletedProcess([], 0, stdout='interface: utun5'),
                               subprocess.CompletedProcess([], 0, stdout='interface: utun5')]
            self.assertTrue((await answer(query, Policy(SITES), ['vpn'], routes)).answer)
        self.assertEqual(routes.known, {'1.1.1.1'})

    def test_restore_unroutes_sites_switched_off(self):
        # The log from before a change of regional sites: questionpro.io is now off
        routes = Routes('ppp1', '', '')
        routes.gateway = {'9.9.9.9'}
        routed = {'1.1.1.1', '2.2.2.2', '3.3.3.3'}

        def route(args, **kwargs):
            if 'delete' in args:
                routed.discard(args[-3])
            interface = 'ppp1' if args[-1] in routed else 'en0'
            return subprocess.CompletedProcess(args, 0, stdout=f'interface: {interface}')

        with patch('subprocess.run', route), patch.object(sys, 'platform', 'darwin'):
            routes.restore('1.1.1.1=www.example.com 2.2.2.2=eu.example.io 3.3.3.3 9.9.9.9=vpn.example.com',
                           Policy('example.com'))
        self.assertEqual(routed, {'1.1.1.1', '3.3.3.3'})
        # Still covered, or from an older log without names: restored by heal()
        self.assertEqual(routes.known, {'1.1.1.1', '3.3.3.3'})

    def test_restore_never_deletes_an_ipsec_child(self):
        # Deleting a child SA makes the FortiGate intercept the whole tunnel: IPsec keeps
        # the route until a reconnect, and heal() won't bring it back after one
        routes = Routes('utun5', '/swanctl', '')
        calls = []

        def run(args, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(args, 0, stdout='interface: utun5')

        with patch('subprocess.run', run), patch.object(sys, 'platform', 'darwin'):
            routes.restore('2.2.2.2=eu.example.io', Policy('example.com'))
        self.assertFalse([args for args in calls if args[0] == '/swanctl' or 'delete' in args])
        self.assertEqual(routes.known, set())

    async def test_heal_restores_routes_lost_on_reconnect(self):
        # A new helper after a reconnect gets the old addresses; DNS answers are cached
        # elsewhere, so no query arrives to route them again.
        routes = Routes('ppp1', '', '')
        # 9.9.9.9 is the gateway: a listed domain can match its name, but the tunnel runs over it
        routes.gateway = {'9.9.9.9'}
        routes.known.update(['1.1.1.1', '8.8.8.8', '9.9.9.9'])
        routed = set()

        def route(args, **kwargs):
            if 'add' in args:
                routed.add(args[-3])
            interface = 'ppp1' if args[-1] in routed else 'en0'
            output = f'x dev {interface}' if args[0] == 'ip' else f'interface: {interface}'
            return subprocess.CompletedProcess(args, 0, stdout=output)

        with patch('subprocess.run', route), patch.object(sys, 'platform', 'darwin'):
            await routes.heal()
            self.assertEqual(routed, {'1.1.1.1', '8.8.8.8'})
            routed.clear()  # link dropped: its routes are gone
            await routes.heal()
            self.assertEqual(routed, {'1.1.1.1', '8.8.8.8'})
