"""Synchronous client for the Handrail v1 lease contract."""
import json
import os
import uuid
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import HTTPRedirectHandler, Request, build_opener


class LeaseError(RuntimeError):
    def __init__(self, status, code):
        self.status = status
        self.code = code
        super().__init__(f"Lease gateway: {code} (HTTP {status})")


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class LeaseClient:
    def __init__(self, url=None, token=None):
        base = url or os.environ.get("HANDRAIL_AGENT_RUNTIME_URL")
        self._token = token or os.environ.get("HANDRAIL_AGENT_RUNTIME_TOKEN")
        if not base or not self._token:
            raise ValueError("Set HANDRAIL_AGENT_RUNTIME_URL and HANDRAIL_AGENT_RUNTIME_TOKEN")
        self._base = base.rstrip("/").removesuffix("/v1") + "/v1"
        self._http = build_opener(_NoRedirect())

    def _request(self, path, body=None, key=None):
        headers = {"Authorization": "Bearer " + self._token,
                   "X-Handrail-Lease-Contract": "1", "Content-Type": "application/json"}
        if key:
            headers["Idempotency-Key"] = key
        try:
            data = None if body is None else json.dumps(body).encode()
            req = Request(self._base + path, data=data, headers=headers)
            with self._http.open(req, timeout=15) as response:
                return json.load(response)
        except HTTPError as error:
            with error:
                try:
                    code = json.load(error)["code"]
                except (KeyError, ValueError, TypeError):
                    code = None
            known = ("slots_unavailable", "provider_quota_exhausted", "project_budget_exhausted",
                     "provider_not_allowed", "model_not_allowed", "invalid_credential")
            raise LeaseError(error.code, code if code in known else "gateway_error") from None
        except (URLError, OSError, ValueError):
            raise RuntimeError("Invalid gateway response or connection failure") from None

    def lease(self, provider, **options):
        key = str(options.get("consumer_ref") or uuid.uuid4()) + "/lease"
        return self._request("/leases", dict(options, provider=provider), key)

    def renew(self, lease_id, **options):
        return self._request("/leases/" + quote(lease_id, safe="") + "/renew", options)

    def release(self, lease_id, usage=None, exit_code=None):
        payload = {k: v for k, v in (("usage", usage), ("exit_code", exit_code)) if v is not None}
        return self._request("/leases/" + quote(lease_id, safe="") + "/release", payload)

    def capacity(self):
        return self._request("/capacity")


def create_lease_client(url=None, token=None):
    return LeaseClient(url, token)
