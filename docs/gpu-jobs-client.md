# GPU-Jobs: Video-Maker-Client

Diese Doku beschreibt ausschließlich die aktuell im Relay-HTTP-Server verdrahteten Endpunkte. Die Job-Coordinatoren sind optionale, operator-konfigurierte Funktionen und standardmäßig deaktiviert. Vor der Nutzung muss der Client `GET /v1/relay/render/capabilities` abfragen und `operational` sowie die zurückgegebenen Limits beachten. Tool-Erkennung allein bedeutet keine einsatzbereite Sandbox.

## Authentifizierung und Ablauf

Jeder hier beschriebene Endpunkt benötigt den bereits gekoppelten, kanonischen `Origin`-Header und `X-Alorbach-Bridge-Token`. Der Token gehört ausschließlich in diesen Header; `Authorization: Bearer`, Query-Parameter oder URL-Token sind für diese APIs kein Auth-Vertrag. Query-Parameter, nicht-kanonische Pfade und fremde Upload-/Job-IDs werden abgelehnt. Browser setzen `Origin` selbst; bei `curl` muss der Client den gepaarten Origin senden.

Der Ablauf lautet: Quelldatei in den owner-gebundenen Upload-Speicher übertragen, mit deren `upload.id` einen verfügbaren Job starten, dessen `status_url` abfragen und nach `completed` einen Link aus `job.artifacts[].url` authentifiziert herunterladen. Uploads werden nicht automatisch an Jobs angehängt oder zwischen Nutzern/Origins geteilt.

Die folgenden Beispiele verwenden PowerShell. Auf der Linux-Box lassen sich die gleichen Aufrufe mit `curl` und `jq` ausführen; Relay-URL und Credentials stammen aus der dortigen sicheren Konfiguration:

```bash
FILE=scene.blend
META=$(jq -cn --argjson n "$(stat -c %s "$FILE")" --arg h "$(sha256sum "$FILE" | cut -d' ' -f1)" '{total_bytes:$n,sha256:$h}')
UPLOAD=$(curl --fail-with-body -sS "$RELAY_BASE/v1/relay/render/uploads/multipart" \
  -H "Origin: $RELAY_ORIGIN" -H "X-Alorbach-Bridge-Token: $RELAY_TOKEN" \
  -F "metadata=$META;type=application/json" -F "file=@$FILE;type=application/octet-stream;filename=blob")
UPLOAD_ID=$(printf '%s' "$UPLOAD" | jq -r '.upload.id')
BODY=$(jq -cn --arg id "$UPLOAD_ID" '{request_id:"render-001",payload:{upload_id:$id,input_type:"blend",backend:"cuda",frame_start:1,frame_end:30,width:1080,height:1920,fps:30,samples:8,output_format:"png_zip"}}')
JOB=$(curl --fail-with-body -sS "$RELAY_BASE/v1/relay/jobs/render/blender" \
  -H "Origin: $RELAY_ORIGIN" -H "X-Alorbach-Bridge-Token: $RELAY_TOKEN" \
  -H 'Content-Type: application/json' --data-binary "$BODY")
STATUS_URL=$(printf '%s' "$JOB" | jq -r '.job.status_url')
curl --fail-with-body -sS "$RELAY_BASE$STATUS_URL" -H "Origin: $RELAY_ORIGIN" -H "X-Alorbach-Bridge-Token: $RELAY_TOKEN"
```

Lege `RELAY_BASE`, `RELAY_ORIGIN` und `RELAY_TOKEN` aus der tatsächlichen Relay- und Pairing-Konfiguration fest. Die Beispiele erfinden weder einen Relay-Port noch eine externe Quelldomain oder Zugangsdaten.

## Datei bereitstellen

### Lokale Datei per Multipart

`POST /v1/relay/render/uploads/multipart` nimmt genau zwei Parts entgegen: zuerst JSON `metadata` mit `total_bytes` und kleingeschriebenem SHA-256 `sha256`, dann `file` als `application/octet-stream`. `curl.exe -F` erzeugt Boundary und bekannte Content-Length automatisch. Der Server validiert Dateigröße und Hash, bevor er `201` mit `upload.id` zurückgibt.

```powershell
$RelayBase = $env:RELAY_BASE.TrimEnd('/')
$RelayOrigin = $env:RELAY_ORIGIN
$PairToken = $env:RELAY_TOKEN
$FilePath = 'C:\path\to\source-file'
$FileInfo = Get-Item -LiteralPath $FilePath
$Sha256 = (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
$Metadata = @{ total_bytes = $FileInfo.Length; sha256 = $Sha256 } | ConvertTo-Json -Compress
$Upload = curl.exe --fail-with-body --silent --show-error `
  "$RelayBase/v1/relay/render/uploads/multipart" `
  -H "Origin: $RelayOrigin" `
  -H "X-Alorbach-Bridge-Token: $PairToken" `
  -F "metadata=$Metadata;type=application/json" `
  -F "file=@$FilePath;type=application/octet-stream;filename=blob" | ConvertFrom-Json
$Upload.upload.id
```

Die Multipart-Route ist staging only: sie startet keinen Job. Sie verlangt `Content-Length`, lehnt chunked Transfer-Encoding ab und erlaubt keine zusätzlichen Parts. Die Upload-Staging-API bietet zusätzlich resumable Chunks: `POST /v1/relay/render/uploads` mit `{total_bytes, chunk_bytes?, sha256}`, `PUT /v1/relay/render/uploads/{id}/chunks/{index}` mit exakter `Content-Length`, `Content-Type: application/octet-stream` und `X-Upload-SHA256`, dann `POST /v1/relay/render/uploads/{id}/complete`. `GET /v1/relay/render/uploads/{id}` liefert Status; `DELETE` löscht einen nicht angehefteten Upload. Chunk-Indizes beginnen bei 0, werden der Reihe nach übertragen, und ein abweichender Retry kollidiert.

### Direkter HTTPS-Import

`POST /v1/relay/render/import-url` nimmt JSON `{url, sha256}` an und antwortet mit `201` und dem fertigen Upload. Der Relay-Server lädt direkt über HTTPS: nur Port 443, öffentlich auflösbare IP-Adressen, keine privaten/reservierten Adressen, keine URL-Zugangsdaten oder Fragmente, höchstens drei Redirects, Status 200 und eine bekannte Content-Length. Es gibt keine HTTP-Authentifizierung zur Quelldomain. Ein unabhängig verlässlich ermittelter SHA-256 der erwarteten Bytes ist Pflicht.

```powershell
$SourceUrl = $env:PUBLIC_SOURCE_HTTPS_URL # direkte, öffentlich erreichbare Datei
$ExpectedSha256 = $env:PUBLIC_SOURCE_SHA256 # erwarteter Hash der Datei, 64 Hex-Zeichen
$Body = @{ url = $SourceUrl; sha256 = $ExpectedSha256.ToLowerInvariant() } | ConvertTo-Json -Compress
$Upload = curl.exe --fail-with-body --silent --show-error `
  "$RelayBase/v1/relay/render/import-url" `
  -H "Origin: $RelayOrigin" `
  -H "X-Alorbach-Bridge-Token: $PairToken" `
  -H 'Content-Type: application/json' `
  --data-binary $Body | ConvertFrom-Json
$Upload.upload.id
```

Dieser Weg gibt dem Relay keinen Zugriff auf private URLs und nimmt keine beliebige Website-Seite als Mediendatei. Standardmäßig gilt ein Upload-Limit von 32 GiB pro Datei; der Operator kann Limits konfigurieren. Tatsächlich verfügbare Quoten können durch Upload-, Owner- und gemeinsam genutzte Speicherbudgets niedriger sein. Das Upload-Store-Default ist 32 GiB je Datei, 64 GiB gesamter Upload-Speicher, 32 GiB je Owner, 32 Uploads und 8 je Owner, 65.536 Chunks und 24 Stunden TTL. Die Konfigurationsobergrenzen betragen 1 TiB je Datei, 4 TiB gesamter Upload-Speicher, 1 TiB je Owner, 1.024 Uploads und 65.536 Chunks. Ein Chunk ist höchstens 32 MiB; Multipart verwendet interne 1-MiB-Chunks und ist daher zusätzlich auf 64 GiB pro Datei begrenzt. Der gemeinsam genutzte Storage-Budget-Default beträgt 50 GiB. Konfigurationen und freier Storage können die nutzbaren Werte reduzieren.

## Unterstützte asynchrone Jobs

Alle Job-POSTs nehmen `Content-Type: application/json` mit `{request_id, payload}` an und antworten bei Annahme mit `202` und `job.id`, `job.status_url`, `job.cancel_url` und `job.artifacts`. `request_id` ist 1–80 Zeichen aus ASCII-Buchstaben, Ziffern, `_` und `-`. Sie ist der Idempotenzschlüssel: gleicher Origin, gleicher Pairing-Token und gleicher normalisierter Payload liefern denselben Job wieder (`replayed: true`); ein anderer Payload mit derselben ID ergibt `409`. Der Schlüsselbereich umfasst also nicht nur `request_id`.

Für Status: `GET` auf `job.status_url`. Für Abbruch: `DELETE` auf die Status-URL oder `POST` auf `job.cancel_url`, ohne Body. Die Antwort `cancel_requested` bestätigt nur den Abbruchwunsch; danach Status pollen, bis ein Endzustand gemeldet wird. Endzustände umfassen `completed`, `failed`, `cancelled` und bei unbestätigtem Worker-Ende `quarantined`. Job-/Artifact-Retention folgt der Storage-Einstellung (Default 24 Stunden, konfigurierbar von 1 bis 720 Stunden). Jobstatus, IDs und Idempotenz-Mapping sind prozesslokal, nicht restartfest. Nach Relay-Neustart kann ein alter Status-Link nicht wiederhergestellt werden. Artifacts-URLs aus dem Manifest sind relativ zur Relay-Basis und benötigen dieselben Auth-Header; sie sind keine öffentlichen oder signierten Download-Links.

### Blender-Render

`POST /v1/relay/jobs/render/blender`. Für Video-Projekte wird ein Upload mit `payload.upload_id` verwendet. Unterstützte `input_type` sind `blend`, `project_zip` und ein nur operatorseitig zugelassenes `python`. Bei ZIP muss `project_file` der exakte `.blend`-Pfad im Archiv sein. Beispiel für ein MP4-Rendering:

```powershell
$Request = @{
  request_id = 'video-render-001'
  payload = @{
    upload_id = $Upload.upload.id
    input_type = 'project_zip'
    project_file = 'scene/main.blend'
    backend = 'cuda'
    frame_start = 1; frame_end = 60; frame_step = 1
    width = 1080; height = 1920; fps = 30; samples = 8
    output_format = 'mp4'
  }
} | ConvertTo-Json -Depth 6 -Compress
$Job = curl.exe --fail-with-body --silent --show-error `
  "$RelayBase/v1/relay/jobs/render/blender" `
  -H "Origin: $RelayOrigin" `
  -H "X-Alorbach-Bridge-Token: $PairToken" `
  -H 'Content-Type: application/json' `
  --data-binary $Request | ConvertFrom-Json
$Job.job.status_url
```

Status-, Abbruch- und Download-Aufrufe verwenden dieselben Header. `status_url` und Artifact-URLs kommen aus der Relay-Antwort:

```powershell
$Status = curl.exe --fail-with-body --silent --show-error `
  "$RelayBase$($Job.job.status_url)" `
  -H "Origin: $RelayOrigin" `
  -H "X-Alorbach-Bridge-Token: $PairToken" | ConvertFrom-Json
$Status.job.status

# Abbruchwunsch; anschließend mit GET weiter pollen.
curl.exe --fail-with-body --silent --show-error -X DELETE `
  "$RelayBase$($Job.job.status_url)" `
  -H "Origin: $RelayOrigin" `
  -H "X-Alorbach-Bridge-Token: $PairToken" | ConvertFrom-Json

# Nur nach completed und vorhandenem Artifact herunterladen.
$Artifact = $Status.job.artifacts | Where-Object { $_.index -eq 'result' } | Select-Object -First 1
if ($Status.job.status -eq 'completed' -and $Artifact) {
  curl.exe --fail-with-body --silent --show-error `
    "$RelayBase$($Artifact.url)" `
    -H "Origin: $RelayOrigin" `
    -H "X-Alorbach-Bridge-Token: $PairToken" `
    --output "$env:TEMP\render.mp4"
}
```

Für `output_format` sind `png_zip`, `mp4` und `both` implementiert; bei Erfolg verweist `job.artifacts` auf `result` und enthält MIME, Größe und SHA-256. `png_zip` kann bei einem bestätigten Timeout auch als explizit `partial` markiertes Ergebnis verfügbar sein. Eingabepayload maximal 2 MiB, Inline-Python-Script höchstens 256 KiB. Technische Obergrenzen: 3.600 Frames, 3.840 Pixel je Dimension, 8.294.400 Pixel je Frame, 8 GiB Input und 40 GiB Output; MP4 maximal 512 MiB. Aktuelles Profil kann deutlich niedrigere Limits setzen (Balanced-Default: 300 Frames, 256 MiB Input, 3 GiB Output). Gültige Payloads müssen zusätzlich höchstens 60 FPS, 128 Samples, gerade MP4-Abmessungen und die aktuellen Operator-Limits einhalten. `GET /v1/relay/render/capabilities` enthält `blender_sandbox.streaming` und die effektiven Blender-Einstellungen.

### Encode

`POST /v1/relay/jobs/encode` nimmt ein zuvor hochgeladenes Video. Es akzeptiert nur `source_mime_type` `video/mp4`, `video/quicktime` oder `video/webm`; `preset` ist `h264-nvenc` oder `hevc-nvenc`, `duration_seconds` höchstens 600, `width` gerade und zwischen 64 und 3.840. Beispielpayload:

```json
{"request_id":"encode-001","payload":{"upload_id":"<upload-id>","source_mime_type":"video/mp4","preset":"h264-nvenc","duration_seconds":60,"width":1920}}
```

`upload_id` muss ein Upload sein, den derselbe Origin und Pairing-Token besitzen. Das Encode-HTTP-Body-Limit beträgt 16 KiB; Quellvideo höchstens 256 MiB, verifiziertes MP4 höchstens 512 MiB. Nur nach erfolgreicher unabhängiger Inhaltsprüfung wird `artifacts/result` mit `video/mp4` bereitgestellt. Das Quell-MIME ist eine Client-Angabe; es ist keine Server-seitige Content-Erkennung beim Upload.

```powershell
$EncodeRequest = @{ request_id = 'encode-001'; payload = @{
  upload_id = $Upload.upload.id; source_mime_type = 'video/mp4'
  preset = 'h264-nvenc'; duration_seconds = 60; width = 1920
} } | ConvertTo-Json -Depth 5 -Compress
$EncodeJob = curl.exe --fail-with-body --silent --show-error `
  "$RelayBase/v1/relay/jobs/encode" `
  -H "Origin: $RelayOrigin" `
  -H "X-Alorbach-Bridge-Token: $PairToken" `
  -H 'Content-Type: application/json' `
  --data-binary $EncodeRequest | ConvertFrom-Json
$EncodeJob.job.status_url
```

### ASR-Transkription

`POST /v1/relay/jobs/asr` erfordert ein hochgeladenes WAV mit exakt `source_mime_type: "audio/wav"`. Nur mono 16-kHz signed 16-bit PCM WAV, maximal 20 MiB und zehn Minuten sind unterstützt. Optionales `language` ist ein zweibuchstabiger oder dreibuchstabiger kleingeschriebener Code wie `de`.

```powershell
$AsrRequest = @{ request_id = 'asr-001'; payload = @{
  upload_id = $Upload.upload.id; source_mime_type = 'audio/wav'; language = 'de'
} } | ConvertTo-Json -Depth 5 -Compress
$AsrJob = curl.exe --fail-with-body --silent --show-error `
  "$RelayBase/v1/relay/jobs/asr" `
  -H "Origin: $RelayOrigin" `
  -H "X-Alorbach-Bridge-Token: $PairToken" `
  -H 'Content-Type: application/json' `
  --data-binary $AsrRequest | ConvertFrom-Json
$AsrJob.job.status_url
```

```json
{"request_id":"asr-001","payload":{"upload_id":"<upload-id>","source_mime_type":"audio/wav","language":"de"}}
```

Nach erfolgreichem Abschluss enthält `job.artifacts` `json` und `srt`, mit authentifizierten Download-URLs. Je Ausgabe gilt ein 8-MiB-Limit. ASR akzeptiert nicht direkt MP4/Video, MP3, Stereo oder andere WAV-Sampleraten; das Extrahieren/Resamplen muss der Client separat erledigen.

### Bild-Upscale (synchron, nur mit operativer Sandbox)

Die Bild-Sandbox behält den bestehenden synchronen Bild-Upscale-Vertrag bei; sie ist kein asynchroner Job mit `status_url`. Prüfe vor Nutzung `image_upscale_sandbox.operational` unter `GET /v1/relay/render/capabilities`. Wenn der Server die Sandbox erzwingt, werden PNG, JPEG oder WebP nur mit den unterstützten Real-ESRGAN-Modellen x2/x4 angenommen. Die Antwort enthält das vorhandene `gateway_completion` und eine `artifact_url`; das Bildartefakt ist immer PNG.

Dieser Pfad verwendet den bereits vorhandenen Binary-Upload und seine Gateway-generierten Header. Clients sollen keine Werte für `X-Alorbach-Job-Token`, `X-Alorbach-Request-Hash` oder `X-Alorbach-Upscale-Payload` erfinden. Die HTTP-Antwort kommt erst nach Ende des GPU-Jobs; bestehende Clients sollen ihr bisheriges Timeout und ihre Abbruchbehandlung beibehalten. Die Einzelheiten und Limits stehen in [upscale-jobs.md](upscale-jobs.md).

### Video-Upscale (nur bei operativer Sandbox)

Nach dem Upload eines unterstützten Matroska-Videos, solange die Capability `upscale_sandbox.operational` wahr ist:

```bash
BODY=$(jq -cn --arg id "$UPLOAD_ID" '{request_id:"upscale-001",payload:{upload_id:$id,source_mime_type:"video/x-matroska",scale:2}}')
curl --fail-with-body -sS "$RELAY_BASE/v1/relay/jobs/render/upscale" \
  -H "Origin: $RELAY_ORIGIN" -H "X-Alorbach-Bridge-Token: $RELAY_TOKEN" \
  -H 'Content-Type: application/json' --data-binary "$BODY"
```

Der Job liefert nach erfolgreicher Verarbeitung einen Matroska-Download. Der aktuelle Vertrag begrenzt die Eingabe auf 32 MiB, 60 Sekunden und 512 × 512 Pixel; weitere Codec- und Audio-Grenzen stehen in [upscale-jobs.md](upscale-jobs.md).

## Verfügbarkeit, Limits und Produktgrenzen

`GET /v1/relay/render/capabilities` ist ein gepaarter, read-only Status-/Capabilities-Aufruf; er liefert `blender_sandbox`, `encode_sandbox`, `asr_sandbox`, `upscale_sandbox` und `image_upscale_sandbox` mit `enabled`, `operational` und verfügbaren Limits. Ein Tool-Versionsfund, erkannte GPU oder vorhandene Remotion-Installation sind keine Ausführungsfreigabe. Die asynchronen Coordinatoren verlangen operatorseitige Konfiguration und private Upload-/Artifact-Speicher; Encode, ASR und Video-Upscale verlangen zusätzlich imagegebundene Validierung und sind standardmäßig deaktiviert. Der Bild-Upscale-Pfad behält den bestehenden synchronen API-Vertrag, ist aber ebenfalls standardmäßig deaktiviert. Blender nutzt separate Operator-Konfiguration und ein gepinntes Image. GPU-Arbeit wird in den gemeinsamen lokalen `JobManager` eingereiht. GPU-Speicher wird nicht pro Job isoliert. Quarantäne nach unbestätigtem Container-Ende ist ein Betriebszustand und kein Client-seitig lösbarer Fehler.

Jeder Coordinator akzeptiert höchstens zwei gleichzeitige JSON-Body-Leser, 32 nicht abgeschlossene Jobs insgesamt, vier je Owner und 4.096 Job-Einträge während der Prozesslaufzeit. Blender-JSON ist auf 2 MiB beschränkt (das Inline-Script selbst auf 256 KiB); Encode- und ASR-JSON auf 16 KiB. Der effektive Blender- und Shared-Storage-Rahmen kann vom Operatorprofil abweichen; bei 503/429 und anderen Statuscodes muss der Client den Serverfehler anzeigen, statt höhere Limits zu versprechen.

Es gibt keinen Quote-, Preis-, Laufzeit-Schätzungs- oder Dry-Run-Endpunkt. Der Client darf anhand von Abmessungen/Frames eigene Eingabeprüfungen machen, aber keine serverseitige Kosten-, ETA- oder Verfügbarkeitszusage ableiten.

**Remotion:** Der gepaarte Status unter `GET /v1/relay/jobs/render/remotion/capabilities` meldet `operational: false`. Die registrierte POST-Route antwortet mit HTTP 503 und `remotion_acceptance_required`. **Video-Upscale:** Der Quellcode enthält eine standardmäßig deaktivierte asynchrone Route unter `/v1/relay/jobs/render/upscale`, alternativ `/v1/relay/jobs/upscale` mit `Prefer: respond-async`. Sie darf erst bei `upscale_sandbox.operational: true` verwendet werden. Derzeit ist sie auf kleine Matroska-Videos mit H.264/FFV1 und optional PCM-Audio begrenzt. **Bild-Upscale:** Der bestehende synchrone Bild-Endpunkt kann bei aktivierter Durchsetzung die separate Sandbox verwenden; prüfe `image_upscale_sandbox.operational` und beachte die engen Bildformate, Modelle und Limits in [upscale-jobs.md](upscale-jobs.md). Keine der Acceptances hat das laufende Relay oder eine Produktionskonfiguration aktiviert.

## Copy-ready Prompt für den Video-Maker-Client

```text
Implementiere im Video-Maker-Client ausschließlich die aktuell unterstützten AI Model Relay GPU-Jobs. Lies zuerst die bestehende Relay-Konfiguration und verwende deren Base-URL, den gepaarten Origin und X-Alorbach-Bridge-Token aus der vorhandenen sicheren Client-Konfiguration. Erfinde weder Endpunkte, Ports, externe Quelldomains, Tokens, Preise noch Laufzeitzusagen. Sende Authentifizierung nur mit dem Header X-Alorbach-Bridge-Token und dem korrekten Origin; niemals im Querystring, URL oder Logs.

Verwende GET /v1/relay/render/capabilities vor dem Anzeigen/Starten einer Funktion. Prüfe jeweils enabled, operational und die aktuellen Serverlimits. Tool-Erkennung ist keine Verfügbarkeitsgarantie. Biete diese Flows an:
1. Upload lokaler Projekt-/Mediendateien via POST /v1/relay/render/uploads/multipart mit genau metadata (total_bytes, SHA-256) und file parts, oder den implementierten resumable chunk flow bei Bedarf.
2. Optionaler direkter Dateiimport ausschließlich über POST /v1/relay/render/import-url mit bereits bekanntem SHA-256; der Relay akzeptiert nur sicher erreichbare öffentliche HTTPS-Dateien und keine URL-Zugangsdaten.
3. Blender via POST /v1/relay/jobs/render/blender. Für Projekt-ZIPs fordere project_file als exakten relativen .blend-Pfad. Verwende nur blend/project_zip; Python nur, wenn Relay-Policy/Fähigkeit es erlaubt. CUDA ist der einzige unterstützte Backend-Wert. Gültige Ausgabeformate: png_zip, mp4, both.
4. Optional getrenntes Encode via POST /v1/relay/jobs/encode nach Upload einer Quelldatei. Unterstützte MIME: video/mp4, video/quicktime, video/webm. Der Blender-Output wird nicht automatisch als Encode-Upload verfügbar.
5. Optional ASR via POST /v1/relay/jobs/asr nach separatem Upload eines mono 16-kHz signed-16-bit PCM WAV bis 20 MiB/600 Sekunden. Video-, MP3-, Stereo- und andere Sample-Rate-Eingaben ablehnen.

Erzeuge für jede neue Ausführung eine eindeutige request_id aus Buchstaben/Ziffern/_/-, 1–80 Zeichen. Bei Netzwerk-Retry dieselbe request_id mit identischem normalisierten Payload wiederverwenden; niemals bei Payload-Änderung denselben Schlüssel nutzen. HTTP 202 ist Annahme, kein Abschluss. Poll job.status_url; bei Abbruch DELETE status_url oder POST cancel_url und danach weiter pollen. Status und Idempotenz sind prozesslokal und nicht restartfest. Lade ausschließlich job.artifacts[].url authentifiziert herunter, nachdem der Job completed ist; behandle partial nur, wenn es explizit gemeldet wird. Erfinde keine Artifact-URLs.

Es gibt keinen Quote/Estimate-Endpunkt und keine Kosten-/ETA-Zusage. Remotion ist für Job-Einreichungen gesperrt. Video-Upscale ist nur bei operativer Sandbox als asynchroner Job unter /v1/relay/jobs/render/upscale verfügbar; beachte den engen Matroska-/Codec-Vertrag aus der Relay-Dokumentation. Bild-Upscale behält den bestehenden synchronen Vertrag und darf nur die durch `image_upscale_sandbox` bestätigten Modelle/Formate/Limits anzeigen. Keine erfolgreiche Acceptance ist ein Nachweis für Produktionsaktivierung. Implementiere klare Meldungen für deaktivierte/nicht operative Coordinatoren, 4xx/409 Idempotenzkonflikte, Quotenfehler, abgelaufene Uploads und quarantined Worker. Gib weder Tokens noch URLs mit Zugangsdaten, Quellprompts, rohe Serverlogs oder lokale Speicherpfade aus.
```

## Implementierungsquellen

- `src/server.js` – Routeneinbindung und `/v1/relay/render/capabilities`
- `src/render-upload-routes.js`, `src/multipart-render-upload.js`, `src/render-url-import-routes.js`, `src/safe-https-download.js` – Upload, Multipart und HTTPS-Import
- `src/render-blender-routes.js`, `src/render-blender-sandbox.js`, `src/relay-settings.js` – Blender-Jobvertrag und Limits
- `src/encode-coordinator-routes.js`, `src/render-encode-sandbox.js` – Encode
- `src/asr-coordinator-routes.js`, `src/asr-sandbox.js` – ASR
- `src/render-capabilities.js` – Erkennungs- und Capability-Aussagen
