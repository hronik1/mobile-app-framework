{{- define "maf.labels" -}}
app.kubernetes.io/name: maf
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "maf.backendImage" -}}
{{- $digest := required "image.digest is required and must be sha256:<64 hex>" .Values.image.digest | toString -}}
{{- if not (regexMatch "^sha256:[a-f0-9]{64}$" $digest) -}}
{{- fail (printf "image.digest must match sha256:<64 lowercase hex>, got %q" $digest) -}}
{{- end -}}
{{- printf "%s@%s" (required "image.repository is required" .Values.image.repository) $digest -}}
{{- end -}}

{{- define "maf.secretName" -}}
{{- if .Values.secrets.create -}}
{{- .Values.secrets.name -}}
{{- else -}}
{{- required "secrets.existingSecret is required when secrets.create is false" .Values.secrets.existingSecret -}}
{{- end -}}
{{- end -}}

{{- define "maf.secretEnv" -}}
{{- range $key := list "SECRET_KEY" "FIRST_SUPERUSER" "FIRST_SUPERUSER_PASSWORD" }}
- name: {{ $key }}
  valueFrom:
    secretKeyRef:
      name: {{ include "maf.secretName" $ }}
      key: {{ $key }}
{{- end }}
{{- if .Values.postgres.enabled }}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: postgres-app
      key: uri
{{- else }}
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ include "maf.secretName" . }}
      key: DATABASE_URL
{{- end }}
{{- end -}}

{{- define "maf.commonEnv" -}}
- name: PROJECT_NAME
  value: {{ .Values.config.projectName | quote }}
- name: FRONTEND_HOST
  value: {{ .Values.config.frontendHost | quote }}
- name: MIN_SUPPORTED_APP_VERSION
  value: {{ .Values.config.minSupportedAppVersion | quote }}
{{- if .Values.otelCollector.enabled }}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: http://otel-collector:4318
{{- end }}
{{- if .Values.valkey.enabled }}
- name: CACHE_BACKEND
  value: valkey
- name: VALKEY_URL
  value: valkey://valkey:6379/0
{{- end }}
{{- if .Values.temporal.enabled }}
- name: TEMPORAL_ENABLED
  value: "true"
- name: TEMPORAL_ADDRESS
  value: temporal-frontend:7233
- name: TEMPORAL_NAMESPACE
  value: {{ .Values.temporal.namespace | quote }}
- name: TEMPORAL_TASK_QUEUE
  value: {{ .Values.temporal.taskQueue | quote }}
{{- end }}
{{- end -}}

{{- define "maf.poolEnv" -}}
- name: DB_POOL_SIZE
  value: {{ .poolSize | quote }}
- name: DB_MAX_OVERFLOW
  value: {{ .maxOverflow | quote }}
{{- end -}}

{{- define "maf.checkBudget" -}}
{{- $apiMax := max (int .Values.api.maxReplicas) (int .Values.api.replicas) -}}
{{- if .Values.hpa.enabled -}}
{{- $apiMax = max $apiMax (int .Values.api.maxReplicas) -}}
{{- end -}}
{{- $api := mul $apiMax (int .Values.api.processes) (add (int .Values.api.dbPoolSize) (int .Values.api.dbMaxOverflow)) -}}
{{- $worker := mul (max (int .Values.worker.maxReplicas) (int .Values.worker.replicas)) (add (int .Values.worker.dbPoolSize) (int .Values.worker.dbMaxOverflow)) -}}
{{- $surge := mul (int .Values.api.processes) (add (int .Values.api.dbPoolSize) (int .Values.api.dbMaxOverflow)) -}}
{{- $total := add $api $worker $surge (int .Values.postgres.overheadConnections) -}}
{{- if .Values.temporal.enabled -}}
{{- $total = add $total (add (int .Values.worker.dbPoolSize) (int .Values.worker.dbMaxOverflow)) -}}
{{- end -}}
{{- if gt $total (int .Values.postgres.maxConnections) -}}
{{- fail (printf "connection pool budget %d exceeds postgres.maxConnections %d" $total (int .Values.postgres.maxConnections)) -}}
{{- end -}}
{{- end -}}
