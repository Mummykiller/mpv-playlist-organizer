import ipaddress
import logging
import os
import socket
import sys
from urllib.parse import urlparse

# Prevent __pycache__ generation
sys.dont_write_bytecode = True
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'

MAX_URL_LENGTH = 4096

# --- Protocol Allowlist ---
ALLOWED_PROTOCOLS = ('http://', 'https://', 'file://', 'udp://', 'rtmp://', 'rtsp://', 'mms://')
ALLOWED_WEB_PROTOCOLS = ('http://', 'https://')

# --- SSRF Blocked Hostnames ---
BLOCKED_HOSTNAMES = {
    'localhost',
    'localhost.localdomain',
    'ip6-localhost',
    'ip6-loopback',
    'metadata.google.internal',
    'metadata.internal',
    'instance-data',
}

_NAT64_NETWORK = ipaddress.ip_network("64:ff9b::/96")
_IPV4_COMPAT_NETWORK = ipaddress.ip_network("::/96")


def parse_obscured_ip(host: str):
    """
    Parses numeric, octal, hex, and dotted-integer IP obfuscation formats
    commonly used in SSRF evasions (e.g., 2130706433, 0177.0.0.1, 0x7f000001).
    Returns an ipaddress.IPv4Address object or None.
    """
    if not host or not isinstance(host, str):
        return None

    # 1. Direct Integer / Dword literal (e.g., 2130706433 for 127.0.0.1)
    if host.isdigit():
        try:
            val = int(host, 10)
            if 0 <= val <= 0xFFFFFFFF:
                return ipaddress.IPv4Address(val)
        except (ValueError, OverflowError) as e:
            logging.debug(f"Obscured IP: Failed to parse integer host '{host}': {e}")

    # 2. Hex Dword (e.g., 0x7f000001 or 0xa9fea9fe)
    if host.lower().startswith('0x') and not any(c in host for c in ':.'):
        try:
            val = int(host, 16)
            if 0 <= val <= 0xFFFFFFFF:
                return ipaddress.IPv4Address(val)
        except (ValueError, OverflowError) as e:
            logging.debug(f"Obscured IP: Failed to parse hex host '{host}': {e}")

    # 3. Classful Dotted variations (octal, hex, and decimal)
    parts = host.split('.')
    if len(parts) in (1, 2, 3, 4):
        try:
            nums = []
            for p in parts:
                p_lower = p.lower()
                if p_lower.startswith('0x'):
                    nums.append(int(p_lower, 16))
                elif p_lower.startswith('0') and len(p_lower) > 1 and p_lower.isdigit():
                    nums.append(int(p_lower, 8))
                elif p_lower.isdigit():
                    nums.append(int(p_lower, 10))
                else:
                    return None

            if len(nums) == 4 and all(0 <= n <= 255 for n in nums):
                return ipaddress.IPv4Address((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3])
            elif len(nums) == 3 and 0 <= nums[0] <= 255 and 0 <= nums[1] <= 255 and 0 <= nums[2] <= 0xFFFF:
                return ipaddress.IPv4Address((nums[0] << 24) | (nums[1] << 16) | nums[2])
            elif len(nums) == 2 and 0 <= nums[0] <= 255 and 0 <= nums[1] <= 0xFFFFFF:
                return ipaddress.IPv4Address((nums[0] << 24) | nums[1])
            elif len(nums) == 1 and 0 <= nums[0] <= 0xFFFFFFFF:
                return ipaddress.IPv4Address(nums[0])
        except (ValueError, OverflowError) as e:
            logging.debug(f"Obscured IP: Failed to parse classful dotted host '{host}': {e}")
            return None

    return None


def _is_unsafe_ip(ip_obj, scheme: str) -> bool:
    if ip_obj.version == 6:
        if ip_obj.ipv4_mapped:
            return _is_unsafe_ip(ip_obj.ipv4_mapped, scheme)
        if ip_obj.sixtofour and _is_unsafe_ip(ip_obj.sixtofour, scheme):
            return True
        if ip_obj.teredo and any(_is_unsafe_ip(t_ip, scheme) for t_ip in ip_obj.teredo):
            return True
        if ip_obj in _NAT64_NETWORK:
            embedded_v4 = ipaddress.IPv4Address(int(ip_obj) & 0xFFFFFFFF)
            if _is_unsafe_ip(embedded_v4, scheme):
                return True
        if ip_obj in _IPV4_COMPAT_NETWORK and int(ip_obj) > 1:
            embedded_v4 = ipaddress.IPv4Address(int(ip_obj) & 0xFFFFFFFF)
            if _is_unsafe_ip(embedded_v4, scheme):
                return True

    if (
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_unspecified
        or ip_obj.is_reserved
        or (ip_obj.is_multicast and scheme != "udp")
    ):
        return True

    if ip_obj.version == 4:
        # 0.0.0.0/8 (current network / Linux local)
        if (int(ip_obj) & 0xFF000000) == 0:
            return True
        # 100.64.0.0/10 (Carrier-Grade NAT RFC 6598)
        if (int(ip_obj) & 0xFFC00000) == 0x64400000:
            return True

    return False


def is_safe_url(url, web_only=False, max_url_length=MAX_URL_LENGTH, getaddrinfo_fn=None):
    """
    Validates a URL against SSRF attacks and unsafe protocols.
    - Rejects disallowed URI schemes (web_only strictly permits http/https).
    - Blocks private IP ranges (RFC 1918), loopback, link-local, CGNAT, 0.0.0.0/8,
      cloud metadata addresses (169.254.169.254, metadata.google.internal),
      and IPv4-mapped IPv6 evasions.
    - Strips userinfo credentials and inspects integer/octal/hex obfuscations.
    """
    if not url or not isinstance(url, str):
        return False

    if len(url) > max_url_length:
        logging.warning("Security: URL exceeds length limit.")
        return False

    try:
        url_lower = url.lower()
        allowed = ALLOWED_WEB_PROTOCOLS if web_only else ALLOWED_PROTOCOLS
        if not url_lower.startswith(allowed):
            logging.warning(f"Security: Rejected unsafe protocol: {url[:10]}...")
            return False

        parsed = urlparse(url)
        scheme = parsed.scheme.lower()
        hostname = parsed.hostname

        # For file:// URLs, hostname is usually empty for local paths (file:///path/to/file)
        if not hostname:
            if scheme == 'file':
                return not web_only
            return False

        clean_host = hostname.strip("[]").lower().rstrip('.')
        if not clean_host:
            return False
        if "%" in clean_host:
            clean_host = clean_host.split("%", 1)[0]

        # 1. Cloud Metadata & Loopback Hostname Denylist
        if (
            clean_host in BLOCKED_HOSTNAMES
            or clean_host.endswith('.localhost')
            or clean_host.endswith('.local')
        ):
            logging.warning(f"Security: SSRF Block for restricted hostname: {clean_host}")
            return False

        # 2. Obscured IP Check (integer, hex dword, octal dotted)
        obscured_ip = parse_obscured_ip(clean_host)
        if obscured_ip is not None:
            if _is_unsafe_ip(obscured_ip, scheme):
                logging.warning(f"Security: Obscured IP SSRF Block for {clean_host} ({obscured_ip})")
                return False
            return True

        # 3. Direct IP Literal Check (IPv4 or IPv6)
        try:
            ip = ipaddress.ip_address(clean_host)
            if _is_unsafe_ip(ip, scheme):
                logging.warning(f"Security: Direct IP SSRF Block for {clean_host}")
                return False
            return True
        except ValueError as e:
            logging.debug(f"SSRF Check: Hostname '{clean_host}' is not a direct IP literal: {e}")

        # 4. Resolution Check (DNS lookup with offline/sandbox fallback)
        resolver = getaddrinfo_fn or socket.getaddrinfo
        try:
            addr_info = resolver(clean_host, None)
            if addr_info:
                for res in addr_info:
                    sockaddr = res[4]
                    if not sockaddr:
                        continue
                    ip_str = sockaddr[0]
                    if isinstance(ip_str, str) and "%" in ip_str:
                        ip_str = ip_str.split("%", 1)[0]
                    ip = ipaddress.ip_address(ip_str)
                    if _is_unsafe_ip(ip, scheme):
                        logging.warning(f"Security: SSRF Block for resolved IP {clean_host} ({ip_str})")
                        return False
        except socket.gaierror as e:
            # When offline or inside network-isolated sandbox, gaierror is expected for legitimate domains
            logging.debug(f"SSRF Check: DNS resolution failed for '{clean_host}': {e}")

        return True
    except Exception as e:
        logging.error(f"Security: SSRF Check Error: {e}")
        return False


def is_safe_web_url(url):
    """Convenience helper enforcing web-only HTTP/HTTPS protocol with SSRF validation."""
    return is_safe_url(url, web_only=True)
