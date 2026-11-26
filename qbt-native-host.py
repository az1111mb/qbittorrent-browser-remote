#!/usr/bin/python3
"""Handle Chrome's single native message and start the fixed Windows task."""
import ipaddress
import json
import re
import struct
import subprocess
import sys
from pathlib import Path

CONFIG = json.loads(Path(__file__).with_name("native-config.json").read_text())
ALLOWED_WIFI = set(CONFIG["allowed_wifi"])
SUBNET = ipaddress.IPv4Network(CONFIG["subnet"])
TARGET = str(ipaddress.IPv4Address(CONFIG["target"]))
SSH_USER = CONFIG["ssh_user"]
TASK = CONFIG["windows_task"]
if not re.fullmatch(r"[A-Za-z0-9_.-]+", SSH_USER) or not re.fullmatch(r"[A-Za-z0-9_.-]+", TASK):
    raise ValueError("Invalid configuration")
WINDOWS_STATUS = """
if (Get-Process qbittorrent -ErrorAction SilentlyContinue) { exit 0 }
exit 3
"""

WINDOWS_START = r"""
$ErrorActionPreference = 'Stop'
if (-not (Get-Process qbittorrent -ErrorAction SilentlyContinue)) {
    Start-ScheduledTask -TaskName __TASK__
}
for ($i = 0; $i -lt 12; $i++) {
    $process = Get-Process qbittorrent -ErrorAction SilentlyContinue
    if ($process) {
        $listener = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue |
            Where-Object { $_.OwningProcess -in $process.Id }
        if ($listener) { exit 0 }
    }
    Start-Sleep -Seconds 1
}
exit 1
"""


def read_local(*command):
    return subprocess.check_output(
        command, text=True, stdin=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, timeout=5
    )


def network_allowed():
    try:
        route = read_local("/sbin/route", "-n", "get", TARGET)
        match = re.search(r"^\s*interface:\s*(en[0-9]+)\s*$", route, re.MULTILINE)
        if not match or re.search(r"^\s*flags:.*\bGATEWAY\b", route, re.MULTILINE):
            return False
        interface = match[1]
        config = read_local("/sbin/ifconfig", interface)
        addresses = re.findall(r"^\s*inet ([0-9.]+) netmask 0xffffff00\b", config, re.MULTILINE)
        if not any(ipaddress.IPv4Address(address) in SUBNET for address in addresses):
            return False

        wifi = json.loads(read_local("/usr/sbin/system_profiler", "-json", "SPAirPortDataType"))
        return any(
            device.get("_name") == interface
            and device.get("spairport_current_network_information", {}).get("_name") in ALLOWED_WIFI
            for adapter in wifi.get("SPAirPortDataType", [])
            for device in adapter.get("spairport_airport_interfaces", [])
        )
    except (subprocess.SubprocessError, OSError, ValueError):
        return False


def handle(message):
    if not isinstance(message, dict) or message.get("action") not in ("network", "status", "start"):
        return {"ok": False, "error": "Неизвестная команда."}
    if not network_allowed():
        return {"ok": False, "error": "Отключено вне доверенной сети."}
    action = message["action"]
    if action == "network":
        return {"ok": True}

    result = subprocess.run(
        ["/usr/bin/ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5",
         "-o", "StrictHostKeyChecking=yes",
         "-o", f"UserKnownHostsFile={Path.home() / '.ssh' / 'known_hosts'}",
         SSH_USER + "@" + TARGET, WINDOWS_START.replace("__TASK__", TASK) if action == "start" else WINDOWS_STATUS],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=25,
        check=False,
    )
    if result.returncode == 0:
        return {"ok": True, "running": True}
    if action == "status" and result.returncode == 3:
        return {"ok": True, "running": False}
    if result.returncode == 255:
        return {"ok": False, "error": "Не удалось подключиться к сервер по SSH."}
    if action == "status":
        return {"ok": False, "error": "сервер не сообщил статус qBittorrent."}
    return {"ok": False, "error": "qBittorrent не запустился. Проверь сеанс Windows на сервер."}


def main():
    stream = sys.stdin.buffer
    header = stream.read(4)
    if len(header) != 4:
        return
    size = struct.unpack("=I", header)[0]
    try:
        message = json.loads(stream.read(size)) if size <= 1024 else None
        reply = handle(message)
    except subprocess.TimeoutExpired:
        reply = {"ok": False, "error": "сервер не подтвердил запуск вовремя."}
    except (ValueError, OSError):
        reply = {"ok": False, "error": "Ошибка помощника запуска qBittorrent."}
    payload = json.dumps(reply).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("=I", len(payload)) + payload)


if __name__ == "__main__":
    main()
