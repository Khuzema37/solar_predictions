import hashlib
import hmac
import json
import os
import secrets
import sqlite3
from datetime import datetime, timedelta
from pathlib import Path
from typing import Optional
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import xgboost as xgb
from fastapi import Body, Depends, FastAPI, Header, HTTPException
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


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    with get_db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                password_salt TEXT NOT NULL,
                system_name TEXT NOT NULL DEFAULT 'My Solar System',
                capacity_kwp REAL NOT NULL,
                inverter_kw REAL NOT NULL,
                daily_consumption_kwh REAL NOT NULL DEFAULT 12.0,
                alerts_enabled INTEGER NOT NULL DEFAULT 1,
                registered_at TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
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
            """
        )


init_db()


def hash_password(password: str, salt: Optional[str] = None) -> tuple[str, str]:
    if salt is None:
        salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000).hex()
    return digest, salt


def today_pk() -> datetime.date:
    return datetime.now(ZoneInfo(TZ)).date()


def serialize_user(row: sqlite3.Row) -> dict:
    reg_date = datetime.strptime(row["registered_at"], "%Y-%m-%d").date()
    days_since = max(1, (today_pk() - reg_date).days + 1)
    return {
        "id": row["id"],
        "username": row["username"],
        "system_name": row["system_name"],
        "capacity_kwp": row["capacity_kwp"],
        "inverter_kw": row["inverter_kw"],
        "daily_consumption_kwh": row["daily_consumption_kwh"],
        "alerts_enabled": bool(row["alerts_enabled"]),
        "registered_at": row["registered_at"],
        "days_since_registered": days_since,
    }


def require_user(authorization: Optional[str] = Header(default=None)) -> sqlite3.Row:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Authentication required.")
    token = authorization.split(" ", 1)[1].strip()
    with get_db() as conn:
        row = conn.execute(
            """
            SELECT u.* FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token = ?
            """,
            (token,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=401, detail="Invalid or expired session.")
    return row


app = FastAPI(title="Solar Energy Forecast API", version="3.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "https://khuzemaqayyum.me",
        "https://khuzema37.github.io",
        "http://localhost:5500",
        "http://127.0.0.1:5500",
        "http://localhost:8000",
        "http://127.0.0.1:8000",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ],
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "DELETE"],
    allow_headers=["*"],
)


@app.get("/health")
def health():
    return {"status": "ok", "model_available": MODEL_PATH.is_file() and META_PATH.is_file()}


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
    username: str = Field(min_length=3, max_length=40)
    password: str = Field(min_length=4, max_length=128)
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
def register(req: RegisterRequest):
    username = req.username.strip().lower()
    pw_hash, salt = hash_password(req.password)
    now_iso = datetime.now(ZoneInfo(TZ)).isoformat()
    reg_date = today_pk().isoformat()
    token = secrets.token_urlsafe(32)

    with get_db() as conn:
        existing = conn.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()
        if existing:
            raise HTTPException(status_code=409, detail="Username already exists.")
        cur = conn.execute(
            """
            INSERT INTO users (
                username, password_hash, password_salt, system_name,
                capacity_kwp, inverter_kw, daily_consumption_kwh,
                alerts_enabled, registered_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        conn.execute(
            "INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)",
            (token, user_id, now_iso),
        )
        user_row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()

    return {"token": token, "user": serialize_user(user_row)}


@app.post("/api/auth/login")
def login(req: LoginRequest):
    username = req.username.strip().lower()
    with get_db() as conn:
        user_row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
        if not user_row:
            raise HTTPException(status_code=401, detail="Invalid username or password.")
        pw_hash, _ = hash_password(req.password, user_row["password_salt"])
        if not hmac.compare_digest(pw_hash, user_row["password_hash"]):
            raise HTTPException(status_code=401, detail="Invalid username or password.")
        token = secrets.token_urlsafe(32)
        conn.execute(
            "INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)",
            (token, user_row["id"], datetime.now(ZoneInfo(TZ)).isoformat()),
        )
    return {"token": token, "user": serialize_user(user_row)}


@app.post("/api/auth/logout")
def logout(authorization: Optional[str] = Header(default=None)):
    if authorization and authorization.startswith("Bearer "):
        token = authorization.split(" ", 1)[1].strip()
        with get_db() as conn:
            conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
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


@app.post("/api/predict")
@app.post("/api/predict/tomorrow")
def predict_solar(request: ForecastRequest = Body(...)):
    capacity_kwp = request.capacity_kwp
    inverter_kw = request.inverter_kw
    df, outlook = forecast_from_client(request)
    date = datetime.strptime(request.date, "%Y-%m-%d").date()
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
    return {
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
