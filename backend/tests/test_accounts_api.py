from __future__ import annotations

import pytest
from httpx import ASGITransport, AsyncClient

from app.api.accounts import _attempts
from app.bootstrap import configure_admin
from app.config import settings
from app.main import app
from app.services.users import COOKIE_NAME

PASSWORD = "a-long-test-password"
NEW_PASSWORD = "another-long-test-password"
WRITE = {"X-TaskFlow-Request": "1"}
TRANSPORT = ASGITransport(app=app)


@pytest.fixture
async def auth_mode(session, monkeypatch):
    monkeypatch.setattr(settings, "auth_enabled", True)
    _attempts.clear()
    await configure_admin(PASSWORD, reset=False)
    yield
    _attempts.clear()


async def login(client, username, password=PASSWORD):
    return await client.post(
        "/api/auth/login", headers=WRITE, json={"username": username, "password": password}
    )


@pytest.mark.asyncio
async def test_login_free_mode_is_local_only(session, monkeypatch):
    monkeypatch.setattr(settings, "auth_enabled", False)
    async with AsyncClient(transport=TRANSPORT, base_url="http://127.0.0.1") as local:
        assert (await local.get("/api/auth/status")).json() == {"enabled": False, "user": None}
        assert (await local.get("/api/jobs")).status_code == 200
        assert (await local.get("/api/users")).status_code == 404
        assert (await local.post(
            "/api/jobs", headers={"Origin": "https://example.test"}, json={}
        )).status_code == 403
    async with AsyncClient(transport=TRANSPORT, base_url="http://example.test") as remote:
        assert (await remote.get("/api/jobs")).status_code == 403
    monkeypatch.setattr(settings, "api_host", "0.0.0.0")
    with pytest.raises(RuntimeError, match="Non-loopback"):
        async with app.router.lifespan_context(app):
            pytest.fail("Unprotected REST API started on a non-loopback host")


@pytest.mark.asyncio
async def test_account_roles_and_revocation(auth_mode):
    async with (
        AsyncClient(transport=TRANSPORT, base_url="https://127.0.0.1") as admin,
        AsyncClient(transport=TRANSPORT, base_url="https://127.0.0.1") as viewer,
    ):
        assert (await viewer.get("/api/jobs")).status_code == 401
        assert (await viewer.get("/api/runs/1/stream")).status_code == 401
        assert (await login(admin, "admin", "wrong")).status_code == 401
        response = await login(admin, "admin")
        assert response.status_code == 200
        cookie_header = response.headers["set-cookie"].lower()
        assert "httponly" in cookie_header and "samesite=strict" in cookie_header
        assert (await admin.post("/api/users", json={})).status_code == 403
        assert (await admin.post("/api/users", headers={**WRITE, "Origin": "https://other.test"},
                                 json={})).status_code == 403
        response = await admin.post(
            "/api/users", headers=WRITE, json={"username": "reader", "password": PASSWORD}
        )
        assert response.status_code == 201
        assert response.json() == {"username": "reader", "role": "viewer", "active": True}
        assert (await login(viewer, "reader")).status_code == 200

        assert (await viewer.get("/api/jobs")).status_code == 200
        assert (await viewer.get("/api/users")).status_code == 403
        assert (await viewer.get("/api/keys")).status_code == 403
        assert (await viewer.delete("/api/jobs/example", headers=WRITE)).status_code == 403

        response = await admin.post(
            "/api/jobs",
            headers={**WRITE, "X-Actor": "spoofed"},
            json={
                "id": "example",
                "name": "Example",
                "owner": "team",
                "steps": [{"id": "hello", "cmd": ["echo", "hello"]}],
            },
        )
        assert response.status_code == 201
        events = (await admin.get("/api/audit")).json()
        assert any(event["kind"] == "job.create" and event["who"] == "admin" for event in events)

        assert (await admin.patch("/api/users/admin", headers=WRITE,
                                  json={"active": False})).status_code == 403
        assert (await admin.patch("/api/users/reader", headers=WRITE,
                                  json={"active": False})).status_code == 200
        assert (await viewer.get("/api/jobs")).status_code == 401
        assert (await login(viewer, "reader")).status_code == 401
        assert (await admin.patch("/api/users/reader", headers=WRITE,
                                  json={"active": True})).status_code == 200
        assert (await viewer.get("/api/jobs")).status_code == 401
        assert (await login(viewer, "reader")).status_code == 200

        assert (await admin.post("/api/users/reader/password", headers=WRITE,
                                 json={"new_password": NEW_PASSWORD})).status_code == 204
        assert (await viewer.get("/api/jobs")).status_code == 401
        assert (await login(viewer, "reader", NEW_PASSWORD)).status_code == 200
        token = viewer.cookies.get(COOKIE_NAME)
        assert (await viewer.post("/api/auth/logout", headers=WRITE)).status_code == 204
        viewer.cookies.set(COOKIE_NAME, token, path="/api")
        assert (await viewer.get("/api/jobs")).status_code == 401


@pytest.mark.asyncio
async def test_change_password_and_local_recovery(auth_mode, monkeypatch):
    monkeypatch.setattr(settings, "auth_secure_cookie", True)
    async with AsyncClient(transport=TRANSPORT, base_url="https://127.0.0.1") as admin:
        response = await login(admin, "admin")
        assert response.status_code == 200
        assert "secure" in response.headers["set-cookie"].lower()
        token = admin.cookies.get(COOKIE_NAME)
        body = {"current_password": PASSWORD, "new_password": "too-short"}
        invalid = await admin.post("/api/auth/password", headers=WRITE, json=body)
        assert invalid.status_code == 422
        assert PASSWORD not in invalid.text and "too-short" not in invalid.text

        body["new_password"] = NEW_PASSWORD
        assert (await admin.post("/api/auth/password", headers=WRITE, json=body)).status_code == 204
        admin.cookies.set(COOKIE_NAME, token, path="/api")
        assert (await admin.get("/api/jobs")).status_code == 401
        assert (await login(admin, "admin", NEW_PASSWORD)).status_code == 200
        await configure_admin(PASSWORD, reset=True)
        assert (await admin.get("/api/jobs")).status_code == 401
        assert (await login(admin, "admin")).status_code == 200
