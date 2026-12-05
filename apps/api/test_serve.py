from fastapi.testclient import TestClient

from serve import app


# unknown api routes must not masquerade as a successful frontend response
def test_unknown_api_route_is_not_spa_fallback():
    with TestClient(app) as client:
        assert client.get("/api/unknown").status_code == 404
        assert client.get("/api/health").json() == {"status": "ok"}
