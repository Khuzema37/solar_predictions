import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import time
from collections import defaultdict
from datetime import datetime, timedelta
from pathlib import Path
from typing import Literal, Optional
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import xgboost as xgb
from fastapi import Body, Depends, FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

BASE = Path(__file__).resolve().parent
MODEL_PATH = BASE / "models" / "solar_xgboost.json"
META_PATH = BASE / "models" / "model_metadata.json"
DB_PATH = BASE / "solar_app.db"
TZ = "Asia/Karachi"

LATITUDE = float(os.getenv("SOLAR_LATITUDE", "29.3956"))
LONGITUDE = float(os.getenv("SOLAR_LONGITUDE", "71.6836"))
TILT = float(os.getenv("SOLAR_TILT", "30"))
AZIMUTH = float(os.getenv("SOLAR_AZIMUTH", "0"))
REFERENCE_KWP = 5.0
REFERENCE_INVERTER_KW = 5.0
PR = 0.85
NOCT = 45.0
TEMP_COEFFICIENT = -0.0035

SESSION_TTL_HOURS = 24
ADMIN_DEFAULT_USER = os.getenv("SOLAR_ADMIN_USER", "khuzema")
ADMIN_DEFAULT_PASS = os.getenv("SOLAR_ADMIN_PASSWORD", "khuzema372")

# In-memory per-IP rate limiter for auth endpoints
_AUTH_ATTEMPTS: dict[str, list[float]] = defaultdict(list)
RATE_LIMIT_MAX = 15
RATE_LIMIT_WINDOW_SEC = 300


def check_rate_limit(request: Request) -> None:
    ip = request.client.host if request.client else "unknown"
    now = time.monotonic()
    window_start = now - RATE_LIMIT_WINDOW_SEC
    recent = [ts for ts in _AUTH_ATTEMPTS[ip] if ts > window_start]
    if len(recent) >= RATE_LIMIT_MAX:
        raise HTTPException(
            status_code=429,
            detail="Too many authentication attempts. Please wait 5 minutes and try again.",
        )
    recent.append(now)
    _AUTH_ATTEMPTS[ip] = recent


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def hash_password(password: str, salt: Optional[str] = None) -> tuple[str, str]:
    if salt is None:
        salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 200_000).hex()
    return digest, salt


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def today_pk() -> datetime.date:
    return datetime.now(ZoneInfo(TZ)).date()


def init_db() -> None:
    with get_db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                password_salt TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user',
                is_active INTEGER NOT NULL DEFAULT 1,
                system_name TEXT NOT NULL DEFAULT 'My Solar System',
                capacity_kwp REAL NOT NULL,
                inverter_kw REAL NOT NULL,
                daily_consumption_kwh REAL NOT NULL DEFAULT 12.0,
                alerts_enabled INTEGER NOT NULL DEFAULT 1,
                registered_at TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                expires_at TEXT NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS prediction_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                date TEXT NOT NULL,
                capacity_kwp REAL NOT NULL,
                inverter_kw REAL NOT NULL,
                total_daily_kwh REAL NOT NULL,
                peak_hour TEXT,
                peak_window TEXT,
                weather_code INTEGER,
                max_temp_c REAL,
                payload_json TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE(user_id, date),
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS site_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS cached_predictions (
                date TEXT NOT NULL,
                capacity_kwp REAL NOT NULL,
                inverter_kw REAL NOT NULL,
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (date, capacity_kwp, inverter_kw)
            );
            """
        )

        # Safe column migrations for existing databases
        user_cols = {row["name"] for row in conn.execute("PRAGMA table_info(users)").fetchall()}
        if "role" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'")
        if "is_active" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1")

        sess_cols = {row["name"] for row in conn.execute("PRAGMA table_info(sessions)").fetchall()}
        if "token_hash" not in sess_cols:
            conn.execute("DROP TABLE sessions")
            conn.execute(
                """
                CREATE TABLE sessions (
                    token_hash TEXT PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    expires_at TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
                )
                """
            )

        # Seed default site settings
        defaults = {
            "maintenance_mode": "0",
            "registration_enabled": "1",
            "announcement": "",
            "drop_threshold_pct": "25",
        }
        for k, v in defaults.items():
            conn.execute("INSERT OR IGNORE INTO site_settings (key, value) VALUES (?, ?)", (k, v))

        # Always sync the configured default admin account on startup
        admin_username = ADMIN_DEFAULT_USER.strip().lower()
        pw_hash, salt = hash_password(ADMIN_DEFAULT_PASS)
        now_iso = datetime.now(ZoneInfo(TZ)).isoformat()
        reg_date = today_pk().isoformat()

        if admin_username != "admin":
            conn.execute("DELETE FROM users WHERE username = 'admin' AND role = 'admin'")

        existing_admin = conn.execute("SELECT id FROM users WHERE username = ?", (admin_username,)).fetchone()
        if existing_admin:
            conn.execute(
                "UPDATE users SET password_hash = ?, password_salt = ?, role = 'admin', is_active = 1 WHERE id = ?",
                (pw_hash, salt, existing_admin["id"]),
            )
        else:
            conn.execute(
                """
                INSERT INTO users (
                    username, password_hash, password_salt, role, is_active,
                    system_name, capacity_kwp, inverter_kw, daily_consumption_kwh,
                    alerts_enabled, registered_at, created_at
                ) VALUES (?, ?, ?, 'admin', 1, 'Admin Solar Monitor', 5.0, 5.0, 12.0, 1, ?, ?)
                """,
                (admin_username, pw_hash, salt, reg_date, now_iso),
            )


init_db()


def get_site_settings() -> dict:
    with get_db() as conn:
        rows = conn.execute("SELECT key, value FROM site_settings").fetchall()
    raw = {r["key"]: r["value"] for r in rows}
    return {
        "maintenance_mode": raw.get("maintenance_mode", "0") == "1",
        "registration_enabled": raw.get("registration_enabled", "1") == "1",
        "announcement": raw.get("announcement", ""),
        "drop_threshold_pct": int(raw.get("drop_threshold_pct", "25")),
    }


def serialize_user(row: sqlite3.Row) -> dict:
    reg_date = datetime.strptime(row["registered_at"], "%Y-%m-%d").date()
    days_since = max(1, (today_pk() - reg_date).days + 1)
    return {
        "id": row["id"],
        "username": row["username"],
        "role": row["role"],
        "is_active": bool(row["is_active"]),
        "system_name": row["system_name"],
        "capacity_kwp": row["capacity_kwp"],
        "inverter_kw": row["inverter_kw"],
        "daily_consumption_kwh": row["daily_consumption_kwh"],
        "alerts_enabled": bool(row["alerts_enabled"]),
        "registered_at": row["registered_at"],
        "days_since_registered": days_since,
    }


def create_session(conn: sqlite3.Connection, user_id: int) -> str:
    raw_token = secrets.token_urlsafe(32)
    now = datetime.now(ZoneInfo(TZ))
    expires = now + timedelta(hours=SESSION_TTL_HOURS)
    conn.execute(
        "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
        (hash_token(raw_token), user_id, expires.isoformat(), now.isoformat()),
    )
    return raw_token


def require_user(authorization: Optional[str] = Header(default=None)) -> sqlite3.Row:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Authentication required.")
    raw_token = authorization.split(" ", 1)[1].strip()
    t_hash = hash_token(raw_token)
    now_iso = datetime.now(ZoneInfo(TZ)).isoformat()

    with get_db() as conn:
        row = conn.execute(
            """
            SELECT u.*, s.expires_at FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ?
            """,
            (t_hash,),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=401, detail="Invalid or expired session.")
        if row["expires_at"] < now_iso:
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (t_hash,))
            raise HTTPException(status_code=401, detail="Session expired. Please sign in again.")
        if not row["is_active"]:
            raise HTTPException(status_code=403, detail="Account is suspended. Contact an administrator.")
    return row


def require_admin(user: sqlite3.Row = Depends(require_user)) -> sqlite3.Row:
    if user["role"] != "admin":
        raise HTTPException(status_code=403, detail="Administrator access required.")
    return user


app = FastAPI(title="Solar Energy Forecast API", version="3.1")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "https://khuzemaqayyum.me",
        "https://khuzema37.github.io",
        "http://localhost:5500",
        "http://127.0.0.1:5500",
        "http://localhost",
        "capacitor://localhost",
        "http://localhost:8000",
        "http://127.0.0.1:8000",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ],
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["Authorization", "Content-Type"],
)


@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Permissions-Policy"] = "geolocation=(), microphone=(), camera=()"
    return response


@app.get("/health")
def health():
    return {"status": "ok", "model_available": MODEL_PATH.is_file() and META_PATH.is_file()}


@app.get("/api/site-config")
def site_config():
    return get_site_settings()


@app.get("/api/system")
def system():
    return {
        "reference_capacity_kwp": REFERENCE_KWP,
        "reference_inverter_kw": REFERENCE_INVERTER_KW,
        "performance_ratio": PR,
        "tilt_degrees": TILT,
        "azimuth_degrees": AZIMUTH,
        "latitude": LATITUDE,
        "longitude": LONGITUDE,
        "timezone": TZ,
    }


# ----------------------------------
# AUTH & PROFILE ENDPOINTS
# ----------------------------------
class RegisterRequest(BaseModel):
    username: str = Field(min_length=3, max_length=40, pattern=r"^[a-zA-Z0-9_.-]+$")
    password: str = Field(min_length=6, max_length=128)
    system_name: str = Field(default="My Solar System", min_length=1, max_length=60)
    capacity_kwp: float = Field(gt=0, le=1000)
    inverter_kw: float = Field(gt=0, le=1000)
    daily_consumption_kwh: float = Field(default=12.0, gt=0, le=10000)
    alerts_enabled: bool = True


class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=40)
    password: str = Field(min_length=1, max_length=128)


class ProfileUpdateRequest(BaseModel):
    system_name: str = Field(min_length=1, max_length=60)
    capacity_kwp: float = Field(gt=0, le=1000)
    inverter_kw: float = Field(gt=0, le=1000)
    daily_consumption_kwh: float = Field(gt=0, le=10000)
    alerts_enabled: bool


@app.post("/api/auth/register")
def register(req: RegisterRequest, request: Request):
    check_rate_limit(request)
    settings = get_site_settings()
    if not settings["registration_enabled"]:
        raise HTTPException(status_code=403, detail="New user registrations are currently disabled by the administrator.")

    username = req.username.strip().lower()
    pw_hash, salt = hash_password(req.password)
    now_iso = datetime.now(ZoneInfo(TZ)).isoformat()
    reg_date = today_pk().isoformat()

    with get_db() as conn:
        existing = conn.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()
        if existing:
            raise HTTPException(status_code=409, detail="Username already exists.")
        cur = conn.execute(
            """
            INSERT INTO users (
                username, password_hash, password_salt, role, is_active,
                system_name, capacity_kwp, inverter_kw, daily_consumption_kwh,
                alerts_enabled, registered_at, created_at
            ) VALUES (?, ?, ?, 'user', 1, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                username,
                pw_hash,
                salt,
                req.system_name.strip(),
                req.capacity_kwp,
                req.inverter_kw,
                req.daily_consumption_kwh,
                1 if req.alerts_enabled else 0,
                reg_date,
                now_iso,
            ),
        )
        user_id = cur.lastrowid
        token = create_session(conn, user_id)
        user_row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()

    return {"token": token, "user": serialize_user(user_row)}


@app.post("/api/auth/login")
def login(req: LoginRequest, request: Request):
    check_rate_limit(request)
    username = req.username.strip().lower()
    with get_db() as conn:
        user_row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
        if not user_row:
            raise HTTPException(status_code=401, detail="Invalid username or password.")
        pw_hash, _ = hash_password(req.password, user_row["password_salt"])
        if not hmac.compare_digest(pw_hash, user_row["password_hash"]):
            raise HTTPException(status_code=401, detail="Invalid username or password.")
        if not user_row["is_active"]:
            raise HTTPException(status_code=403, detail="Account is suspended. Contact an administrator.")
        token = create_session(conn, user_row["id"])
    return {"token": token, "user": serialize_user(user_row)}


@app.post("/api/auth/logout")
def logout(authorization: Optional[str] = Header(default=None)):
    if authorization and authorization.startswith("Bearer "):
        raw_token = authorization.split(" ", 1)[1].strip()
        with get_db() as conn:
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (hash_token(raw_token),))
    return {"status": "logged_out"}


@app.get("/api/auth/me")
def get_me(user: sqlite3.Row = Depends(require_user)):
    return {"user": serialize_user(user)}


@app.put("/api/profile")
def update_profile(req: ProfileUpdateRequest, user: sqlite3.Row = Depends(require_user)):
    with get_db() as conn:
        conn.execute(
            """
            UPDATE users
            SET system_name = ?, capacity_kwp = ?, inverter_kw = ?,
                daily_consumption_kwh = ?, alerts_enabled = ?
            WHERE id = ?
            """,
            (
                req.system_name.strip(),
                req.capacity_kwp,
                req.inverter_kw,
                req.daily_consumption_kwh,
                1 if req.alerts_enabled else 0,
                user["id"],
            ),
        )
        updated = conn.execute("SELECT * FROM users WHERE id = ?", (user["id"],)).fetchone()
    return {"user": serialize_user(updated)}


# ----------------------------------
# ADMIN ENDPOINTS
# ----------------------------------
class AdminUserPatch(BaseModel):
    is_active: Optional[bool] = None
    role: Optional[Literal["user", "admin"]] = None


class AdminSettingsUpdate(BaseModel):
    maintenance_mode: bool
    registration_enabled: bool
    announcement: str = Field(default="", max_length=250)
    drop_threshold_pct: int = Field(default=25, ge=5, le=90)


@app.get("/api/admin/overview")
def admin_overview(admin: sqlite3.Row = Depends(require_admin)):
    with get_db() as conn:
        user_rows = conn.execute(
            """
            SELECT u.*, COUNT(h.id) AS prediction_count
            FROM users u
            LEFT JOIN prediction_history h ON h.user_id = u.id
            GROUP BY u.id
            ORDER BY u.id ASC
            """
        ).fetchall()
        total_preds = conn.execute("SELECT COUNT(*) AS cnt FROM prediction_history").fetchone()["cnt"]

    users_list = []
    for r in user_rows:
        u = serialize_user(r)
        u["prediction_count"] = r["prediction_count"]
        users_list.append(u)

    return {
        "stats": {
            "total_users": len(users_list),
            "active_users": sum(1 for u in users_list if u["is_active"]),
            "total_predictions": total_preds,
        },
        "users": users_list,
        "settings": get_site_settings(),
    }


@app.patch("/api/admin/users/{user_id}")
def admin_update_user(user_id: int, patch: AdminUserPatch, admin: sqlite3.Row = Depends(require_admin)):
    if user_id == admin["id"]:
        raise HTTPException(status_code=400, detail="You cannot modify your own admin status or suspend yourself.")

    with get_db() as conn:
        target = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if not target:
            raise HTTPException(status_code=404, detail="User not found.")

        new_active = target["is_active"] if patch.is_active is None else (1 if patch.is_active else 0)
        new_role = target["role"] if patch.role is None else patch.role

        conn.execute(
            "UPDATE users SET is_active = ?, role = ? WHERE id = ?",
            (new_active, new_role, user_id),
        )
        if not new_active:
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
        updated = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()

    return {"user": serialize_user(updated)}


@app.delete("/api/admin/users/{user_id}")
def admin_delete_user(user_id: int, admin: sqlite3.Row = Depends(require_admin)):
    if user_id == admin["id"]:
        raise HTTPException(status_code=400, detail="You cannot delete your own admin account.")

    with get_db() as conn:
        cur = conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="User not found.")
    return {"status": "deleted", "user_id": user_id}


@app.put("/api/admin/settings")
def admin_update_settings(req: AdminSettingsUpdate, admin: sqlite3.Row = Depends(require_admin)):
    updates = {
        "maintenance_mode": "1" if req.maintenance_mode else "0",
        "registration_enabled": "1" if req.registration_enabled else "0",
        "announcement": req.announcement.strip(),
        "drop_threshold_pct": str(req.drop_threshold_pct),
    }
    with get_db() as conn:
        for k, v in updates.items():
            conn.execute("INSERT OR REPLACE INTO site_settings (key, value) VALUES (?, ?)", (k, v))
    return {"settings": get_site_settings()}


# ----------------------------------
# HISTORY ENDPOINTS (LOGGED-IN USERS)
# ----------------------------------
class HistorySaveRequest(BaseModel):
    date: str
    capacity_kwp: float
    inverter_kw: float
    total_daily_kwh: float
    peak_hour: str = "--"
    peak_window: str = "--"
    weather_code: Optional[int] = None
    max_temp_c: Optional[float] = None
    payload: dict


@app.get("/api/history")
def get_user_history(user: sqlite3.Row = Depends(require_user)):
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT date, capacity_kwp, inverter_kw, total_daily_kwh,
                   peak_hour, peak_window, weather_code, max_temp_c,
                   payload_json, updated_at
            FROM prediction_history
            WHERE user_id = ?
            ORDER BY date DESC
            """,
            (user["id"],),
        ).fetchall()

    items = []
    for r in rows:
        items.append(
            {
                "date": r["date"],
                "capacity_kwp": r["capacity_kwp"],
                "inverter_kw": r["inverter_kw"],
                "total_daily_kwh": r["total_daily_kwh"],
                "peak_hour": r["peak_hour"],
                "peak_window": r["peak_window"],
                "weather_code": r["weather_code"],
                "max_temp_c": r["max_temp_c"],
                "payload": json.loads(r["payload_json"]),
                "updated_at": r["updated_at"],
            }
        )
    user_info = serialize_user(user)
    return {
        "registered_at": user_info["registered_at"],
        "days_since_registered": user_info["days_since_registered"],
        "items": items,
    }


@app.post("/api/history")
def save_user_history(req: HistorySaveRequest, user: sqlite3.Row = Depends(require_user)):
    now_iso = datetime.now(ZoneInfo(TZ)).isoformat()
    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO prediction_history (
                user_id, date, capacity_kwp, inverter_kw, total_daily_kwh,
                peak_hour, peak_window, weather_code, max_temp_c,
                payload_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, date) DO UPDATE SET
                capacity_kwp = excluded.capacity_kwp,
                inverter_kw = excluded.inverter_kw,
                total_daily_kwh = excluded.total_daily_kwh,
                peak_hour = excluded.peak_hour,
                peak_window = excluded.peak_window,
                weather_code = excluded.weather_code,
                max_temp_c = excluded.max_temp_c,
                payload_json = excluded.payload_json,
                updated_at = excluded.updated_at
            """,
            (
                user["id"],
                req.date,
                req.capacity_kwp,
                req.inverter_kw,
                req.total_daily_kwh,
                req.peak_hour,
                req.peak_window,
                req.weather_code,
                req.max_temp_c,
                json.dumps(req.payload),
                now_iso,
            ),
        )
    return {"status": "saved", "date": req.date}


# ----------------------------------
# SOLAR FORECAST MODEL ENDPOINTS
# ----------------------------------
class ForecastRequest(BaseModel):
    capacity_kwp: float = Field(gt=0, le=1000)
    inverter_kw: float = Field(gt=0, le=1000)
    date: str
    hourly: dict
    daily: dict


def forecast_from_client(request: ForecastRequest):
    """Validate and normalize the Open-Meteo forecast sent by app.js."""
    today = today_pk()
    try:
        requested_date = datetime.strptime(request.date, "%Y-%m-%d").date()
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Forecast date must use YYYY-MM-DD format.") from exc
    first_allowed = today - timedelta(days=30)
    last_allowed = today + timedelta(days=3)
    if not first_allowed <= requested_date <= last_allowed:
        raise HTTPException(
            status_code=400,
            detail=f"Forecast date must be between {first_allowed.isoformat()} and {last_allowed.isoformat()}.",
        )

    required = [
        "time", "temperature_2m", "relative_humidity_2m", "cloud_cover",
        "shortwave_radiation", "direct_normal_irradiance", "diffuse_radiation",
        "global_tilted_irradiance", "wind_speed_10m", "precipitation",
    ]
    missing = [name for name in required if name not in request.hourly]
    if missing:
        raise HTTPException(status_code=422, detail=f"Missing hourly weather fields: {missing}")

    try:
        df = pd.DataFrame(request.hourly)
        if len(df) != 24 or df["time"].nunique() != 24:
            raise ValueError("Expected 24 unique hourly records.")
        df["time"] = pd.to_datetime(df["time"], format="%Y-%m-%dT%H:%M")
        if df["time"].dt.strftime("%Y-%m-%d").nunique() != 1 or df["time"].dt.strftime("%Y-%m-%d").iloc[0] != request.date:
            raise ValueError("Hourly timestamps do not match the requested forecast date.")
        numeric_fields = [name for name in df.columns if name != "time"]
        df[numeric_fields] = df[numeric_fields].apply(pd.to_numeric, errors="coerce")
        if df[numeric_fields].isna().any().any() or not np.isfinite(df[numeric_fields].to_numpy(dtype=float)).all():
            raise ValueError("Hourly weather data contains missing or non-numeric values.")

        daily = request.daily
        for field in ["temperature_2m_max", "precipitation_sum", "weather_code"]:
            if field not in daily or not isinstance(daily[field], list) or not daily[field]:
                raise ValueError(f"Missing daily weather field: {field}")
        outlook = {
            "max_temperature_c": float(daily["temperature_2m_max"][0]),
            "precipitation_mm": float(daily["precipitation_sum"][0]),
            "weather_code": int(daily["weather_code"][0]),
        }
        if not all(np.isfinite(v) for v in outlook.values()):
            raise ValueError("Daily weather data contains invalid values.")
        return df, outlook
    except (ValueError, TypeError, KeyError) as exc:
        raise HTTPException(status_code=422, detail=f"Invalid weather forecast payload: {exc}") from exc


def physics_estimate(df, capacity, inverter):
    gti = df["global_tilted_irradiance"].clip(lower=0).to_numpy(dtype=float)
    ambient = df["temperature_2m"].to_numpy(dtype=float)
    cell_temp = ambient + (NOCT - 20) / 800 * gti
    factor = np.maximum(0, 1 + TEMP_COEFFICIENT * (cell_temp - 25))
    dc = capacity * gti / 1000 * PR * factor
    return np.clip(dc, 0, inverter)


def reference_model(df):
    if not MODEL_PATH.is_file() or not META_PATH.is_file():
        raise HTTPException(status_code=503, detail="Trained model or metadata missing from models/ directory")
    try:
        metadata = json.loads(META_PATH.read_text(encoding="utf-8"))
        df = df.copy()
        df["hour"] = df["time"].dt.hour
        df["day_of_year"] = df["time"].dt.dayofyear
        df["month"] = df["time"].dt.month
        df["hour_sin"] = np.sin(2 * np.pi * df["hour"] / 24)
        df["hour_cos"] = np.cos(2 * np.pi * df["hour"] / 24)
        df["day_sin"] = np.sin(2 * np.pi * df["day_of_year"] / 365)
        df["day_cos"] = np.cos(2 * np.pi * df["day_of_year"] / 365)
        features = metadata["features"]
        missing = [name for name in features if name not in df.columns]
        if missing:
            raise ValueError(f"Missing model features: {missing}")
        booster = xgb.Booster()
        booster.load_model(str(MODEL_PATH))
        matrix = xgb.DMatrix(df[features], feature_names=features)
        best = metadata.get("best_iteration")
        options = {"iteration_range": (0, int(best) + 1)} if best is not None else {}
        values = booster.predict(matrix, **options)
        values = np.clip(values, 0, REFERENCE_INVERTER_KW)
        return np.where(df["global_tilted_irradiance"].to_numpy() <= 0, 0, values)
    except (OSError, ValueError, KeyError, TypeError, xgb.core.XGBoostError) as exc:
        raise HTTPException(status_code=500, detail=f"Unable to run trained model: {exc}") from exc


def _cache_lookup(date_str: str, capacity_kwp: float, inverter_kw: float) -> Optional[dict]:
    cap_key = round(float(capacity_kwp), 2)
    inv_key = round(float(inverter_kw), 2)
    with get_db() as conn:
        row = conn.execute(
            """
            SELECT payload_json, updated_at
            FROM cached_predictions
            WHERE date = ? AND capacity_kwp = ? AND inverter_kw = ?
            """,
            (date_str, cap_key, inv_key),
        ).fetchone()
    if not row:
        return None
    try:
        payload = json.loads(row["payload_json"])
        payload["cached"] = True
        payload["cached_at"] = row["updated_at"]
        return payload
    except (ValueError, TypeError):
        return None


def _cache_store(date_str: str, capacity_kwp: float, inverter_kw: float, payload: dict) -> None:
    cap_key = round(float(capacity_kwp), 2)
    inv_key = round(float(inverter_kw), 2)
    now_iso = datetime.now(ZoneInfo(TZ)).isoformat()
    to_store = {k: v for k, v in payload.items() if k not in ("cached", "cached_at")}
    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO cached_predictions (date, capacity_kwp, inverter_kw, payload_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(date, capacity_kwp, inverter_kw) DO UPDATE SET
                payload_json = excluded.payload_json,
                updated_at = excluded.updated_at
            """,
            (date_str, cap_key, inv_key, json.dumps(to_store), now_iso, now_iso),
        )


@app.get("/api/predictions/cached")
def get_cached_prediction(date: str, capacity_kwp: float = 5.0, inverter_kw: float = 5.0):
    try:
        datetime.strptime(date, "%Y-%m-%d")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="date must use YYYY-MM-DD format.") from exc
    payload = _cache_lookup(date, capacity_kwp, inverter_kw)
    if not payload:
        raise HTTPException(status_code=404, detail="No cached prediction found for this date and system size.")
    return payload


@app.get("/api/predictions/cached/range")
def get_cached_predictions_range(start_date: str, end_date: str, capacity_kwp: float = 5.0, inverter_kw: float = 5.0):
    cap_key = round(float(capacity_kwp), 2)
    inv_key = round(float(inverter_kw), 2)
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT date, payload_json, updated_at
            FROM cached_predictions
            WHERE date >= ? AND date <= ? AND capacity_kwp = ? AND inverter_kw = ?
            ORDER BY date ASC
            """,
            (start_date, end_date, cap_key, inv_key),
        ).fetchall()
    results = {}
    for row in rows:
        try:
            payload = json.loads(row["payload_json"])
            payload["cached"] = True
            payload["cached_at"] = row["updated_at"]
            results[row["date"]] = payload
        except (ValueError, TypeError):
            continue
    return {"predictions": results}


@app.post("/api/predict")
@app.post("/api/predict/tomorrow")
def predict_solar(request: ForecastRequest = Body(...)):
    capacity_kwp = request.capacity_kwp
    inverter_kw = request.inverter_kw
    try:
        req_date = datetime.strptime(request.date, "%Y-%m-%d").date()
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Forecast date must use YYYY-MM-DD format.") from exc

    # Past days are immutable: serve straight from SQLite without re-running the model
    if req_date < today_pk():
        cached = _cache_lookup(req_date.isoformat(), capacity_kwp, inverter_kw)
        if cached is not None:
            return cached

    df, outlook = forecast_from_client(request)
    date = req_date
    reference = reference_model(df)
    physics = physics_estimate(df, capacity_kwp, inverter_kw)
    scale = capacity_kwp / REFERENCE_KWP
    proportional = np.isclose(inverter_kw, REFERENCE_INVERTER_KW * scale, rtol=1e-6, atol=1e-6)
    if proportional:
        predicted = np.clip(reference * scale, 0, inverter_kw)
        method = "xgboost_scaled_reference"
        note = "XGBoost 5 kWp reference scaled under the same inverter-to-array ratio."
    else:
        predicted = physics
        method = "parameterized_physics"
        note = "Custom inverter ratio: physics estimate used."
    hourly = []
    for i, row in df.iterrows():
        hourly.append(
            {
                "time": row["time"].strftime("%Y-%m-%dT%H:%M:%S"),
                "irradiance_w_m2": round(float(row["global_tilted_irradiance"]), 3),
                "temperature_c": round(float(row["temperature_2m"]), 2),
                "cloud_cover_pct": round(float(row["cloud_cover"]), 1),
                "predicted_energy_kwh": round(float(predicted[i]), 6),
                "physics_energy_kwh": round(float(physics[i]), 6),
            }
        )
    result = {
        "date": date.isoformat(),
        "timezone": TZ,
        "method": method,
        "method_note": note,
        "system": {"capacity_kwp": capacity_kwp, "inverter_kw": inverter_kw},
        "total_daily_kwh": round(float(predicted.sum()), 4),
        "physics_total_kwh": round(float(physics.sum()), 4),
        "hourly": hourly,
        "outlook": outlook,
    }
    # Only store previous days (immutable records), never today/tomorrow/future days
    if date < today_pk():
        try:
            _cache_store(date.isoformat(), capacity_kwp, inverter_kw, result)
        except sqlite3.Error:
            pass
    return result


@app.get("/")
def serve_index():
    index_file = BASE / "index.html"
    if not index_file.is_file():
        raise HTTPException(status_code=404, detail="Frontend index.html not found.")
    return FileResponse(index_file)


@app.get("/style.css")
def serve_css():
    css_file = BASE / "style.css"
    if not css_file.is_file():
        raise HTTPException(status_code=404, detail="style.css not found.")
    return FileResponse(css_file, media_type="text/css")


@app.get("/app.js")
def serve_js():
    js_file = BASE / "app.js"
    if not js_file.is_file():
        raise HTTPException(status_code=404, detail="app.js not found.")
    return FileResponse(js_file, media_type="application/javascript")


@app.get("/manifest.json")
def serve_manifest():
    manifest_file = BASE / "manifest.json"
    if not manifest_file.is_file():
        raise HTTPException(status_code=404, detail="manifest.json not found.")
    return FileResponse(manifest_file, media_type="application/manifest+json")


@app.get("/sw.js")
def serve_sw():
    sw_file = BASE / "sw.js"
    if not sw_file.is_file():
        raise HTTPException(status_code=404, detail="sw.js not found.")
    return FileResponse(sw_file, media_type="application/javascript")


@app.get("/icon.svg")
def serve_icon():
    icon_file = BASE / "icon.svg"
    if not icon_file.is_file():
        raise HTTPException(status_code=404, detail="icon.svg not found.")
    return FileResponse(icon_file, media_type="image/svg+xml")
