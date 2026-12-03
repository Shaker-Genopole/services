"""Edge layer of the ZK-SLA platform: virtual sensors, gateway and MCP server."""

import hashlib
import hmac


def pseudonymize(raw: str, key: str) -> str:
    """Same HMAC-SHA256 pseudonym as `@zk-sla/shared-utils` (first 32 hex chars)."""
    return hmac.new(key.encode(), raw.encode(), hashlib.sha256).hexdigest()[:32]
