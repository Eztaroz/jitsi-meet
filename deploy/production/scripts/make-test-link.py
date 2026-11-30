#!/usr/bin/env python3
"""Make a test link for the deployment, with a token signed as JWT-CONTRACT.md defines it (RS256).

The issuer's private key never leaves this machine. Signing uses the `cryptography` package when it is installed, and
the `openssl` command otherwise.

    python make-test-link.py --key issuer-private.pem check
    python make-test-link.py --key issuer-private.pem patient test-hn-1
    python make-test-link.py --key issuer-private.pem staff <the station's lounge room> --name "Test staff"
    python make-test-link.py --key issuer-private.pem coordinator

The key may also come from TELE_MEET_ISSUER_KEY, the deployment from TELE_MEET_URL, and the key id from TELE_MEET_KID.
`check` says whether the key is the pair of the public key the deployment publishes for the key id: a link signed with
another key is refused (`bad_signature`, or `unknown_key` when nothing is published for the key id).
"""
import argparse
import base64
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request

DEFAULT_URL = 'https://tele-meet.medicine.psu.ac.th'
DEFAULT_KID = 'tele-med/key-2026-11'


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b'=').decode('ascii')


def sign_rs256(key_file: str, data: bytes) -> bytes:
    """Signs with RSASSA-PKCS1-v1_5 and SHA-256, as RS256 is."""
    try:
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import padding
    except ImportError:
        return subprocess.run([ 'openssl', 'dgst', '-sha256', '-sign', key_file ], input=data, capture_output=True,
                              check=True).stdout
    with open(key_file, 'rb') as f:
        key = serialization.load_pem_private_key(f.read(), password=None)

    return key.sign(data, padding.PKCS1v15(), hashes.SHA256())


def public_der(key_file: str) -> bytes:
    """The DER of the public half of a private key."""
    try:
        from cryptography.hazmat.primitives import serialization
    except ImportError:
        return subprocess.run([ 'openssl', 'pkey', '-in', key_file, '-pubout', '-outform', 'DER' ], capture_output=True,
                              check=True).stdout
    with open(key_file, 'rb') as f:
        key = serialization.load_pem_private_key(f.read(), password=None)

    return key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)


def published_der(base: str, kid: str) -> bytes | None:
    """The DER of the public key the deployment publishes for the key id, or None when there is none."""
    name = hashlib.sha256(kid.encode()).hexdigest()
    try:
        with urllib.request.urlopen(f'{base}/.well-known/asap/{name}.pem', timeout=10) as response:
            pem = response.read().decode('ascii')
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        raise
    body = ''.join(line for line in pem.splitlines() if line and not line.startswith('-----'))

    return base64.b64decode(body)


def check(args: argparse.Namespace) -> int:
    mine = public_der(args.key)
    published = published_der(args.url, args.kid)
    print(f'key fingerprint:       {hashlib.sha256(mine).hexdigest()}')
    if published is None:
        print(f'nothing is published for {args.kid} on {args.url}: links would be refused (unknown_key)')

        return 1
    print(f'published fingerprint: {hashlib.sha256(published).hexdigest()}')
    if mine != published:
        print('they differ: links signed with this key would be refused (bad_signature)')

        return 1
    print(f'the key is the pair of {args.kid}: its links will be accepted')

    return 0


def make_link(args: argparse.Namespace) -> int:
    role = args.role
    now = int(time.time())
    room = args.room
    if role != 'coordinator' and not room:
        sys.exit(f'{role} needs a room: the patient\'s HN, or the station\'s lounge')

    # A patient's token opens their own room only, as Prosody names it: lower-case and URL-encoded (JWT-CONTRACT.md).
    room_claim = urllib.parse.quote(room, safe='').lower() if role == 'patient' else '*'
    header = { 'alg': 'RS256', 'kid': args.kid, 'typ': 'JWT' }
    payload = {
        'aud': args.aud,
        'context': { 'user': {
            'hospital_role': role,
            'id': args.id or f'test-{role}-1',
            'name': args.name or f'Test {role}'
        } },
        'exp': now + int(args.hours * 3600),
        'iat': now,
        'iss': args.iss,
        'nbf': now - 60,
        'room': room_claim,
        'sub': args.sub
    }
    unsigned = f'{b64url(json.dumps(header, separators=(",", ":")).encode())}.' \
        f'{b64url(json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode())}'
    token = f'{unsigned}.{b64url(sign_rs256(args.key, unsigned.encode("ascii")))}'

    if role == 'coordinator':
        print(f'{args.url}/coordinator/screen#jwt={token}')
    else:
        print(f'{args.url}/{urllib.parse.quote(room, safe="")}?jwt={token}')
    expires = time.strftime('%Y-%m-%d %H:%M', time.localtime(payload['exp']))
    print(f'{role} "{payload["context"]["user"]["name"]}", room claim "{room_claim}", expires {expires}', file=sys.stderr)

    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description='Make a test link for the telemedicine deployment.')
    parser.add_argument('role', choices=[ 'patient', 'staff', 'coordinator', 'check' ])
    parser.add_argument('room', nargs='?', help='the patient\'s HN, or the station\'s lounge room for staff')
    parser.add_argument('--key', default=os.environ.get('TELE_MEET_ISSUER_KEY'), help='the issuer\'s private key (PEM)')
    parser.add_argument('--kid', default=os.environ.get('TELE_MEET_KID', DEFAULT_KID))
    parser.add_argument('--url', default=os.environ.get('TELE_MEET_URL', DEFAULT_URL))
    parser.add_argument('--name', help='the name shown in the room and on the coordinator\'s screen')
    parser.add_argument('--id', help='the person\'s id (default test-<role>-1)')
    parser.add_argument('--hours', type=float, default=2, help='how long the link works (default 2)')
    parser.add_argument('--iss', default='tele-med')
    parser.add_argument('--aud', default='jitsi')
    parser.add_argument('--sub', default='meet.jitsi')
    args = parser.parse_args()
    if not args.key:
        parser.error('give --key, or set TELE_MEET_ISSUER_KEY')
    args.url = args.url.rstrip('/')

    return check(args) if args.role == 'check' else make_link(args)


if __name__ == '__main__':
    sys.exit(main())
