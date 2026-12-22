{{/*
How an agent sits on the machine: its devices, its docker, its desktop, its network, the ports it serves and
what it may use. agents.yaml includes these in blocks of their own.
*/}}

{{/*
One agent's settings for the machine, as JSON: (dict "root" $ "agent" $agent). Each key is the
agent's own when it has it, the office's when not (key by key: an agent's false wins too).
*/}}
{{- define "wstack.host" -}}
{{- $v := .root.Values -}}
{{- $a := .agent -}}
{{- $out := dict "id" $a.id -}}
{{- $od := $v.devices | default dict -}}
{{- $ad := $a.devices | default dict -}}
{{- range $k := list "kvm" "gpu" }}{{ $_ := set $out $k (ternary (index $ad $k) (index $od $k) (hasKey $ad $k) | default false) }}{{ end -}}
{{- $on := $v.network | default dict -}}
{{- $an := $a.network | default dict -}}
{{- range $k := list "coworkers" "lan" }}{{ $_ := set $out $k (ternary (index $an $k) (index $on $k) (hasKey $an $k) | default false) }}{{ end -}}
{{- $_ := set $out "docker" (ternary $a.docker $v.docker (hasKey $a "docker") | default false) -}}
{{- $_ := set $out "blind" (ternary $a.blind ($v.blind | default dict).enabled (hasKey $a "blind") | default false) -}}
{{- /* desktop: key by key like the rest, and an agent's plain true or false is its enabled */ -}}
{{- $desk := $v.desktop | default dict -}}
{{- $own := ternary (dict "enabled" $a.desktop) ($a.desktop | default dict) (kindIs "bool" $a.desktop) -}}
{{- $_ := set $out "desktop" (ternary $own.enabled $desk.enabled (hasKey $own "enabled") | default false) -}}
{{- $_ := set $out "desktopResolution" ($own.resolution | default $desk.resolution) -}}
{{- $_ := set $out "desktopResources" (merge (dict) ($own.resources | default dict) ($desk.resources | default dict)) -}}
{{- $or := $v.resources | default dict -}}
{{- $ar := $a.resources | default dict -}}
{{- range $k := list "cpu" "memory" }}{{ with ternary (index $ar $k) (index $or $k) (hasKey $ar $k) }}{{ $_ := set $out $k (toString .) }}{{ end }}{{ end -}}
{{- $_ := set $out "ports" ($a.ports | default list) -}}
{{- toJson $out -}}
{{- end }}

{{/* Whether any agent has a setting on: (dict "root" $ "key" "docker"). "true" or "". */}}
{{- define "wstack.anyAgent" -}}
{{- $root := .root -}}
{{- $key := .key -}}
{{- range $a := $root.Values.agents | default list }}{{ if index (include "wstack.host" (dict "root" $root "agent" $a) | fromJson) $key }}true{{ end }}{{ end -}}
{{- end }}

{{/* The labels the network rules pick an agent's pod by. */}}
{{- define "wstack.hostLabels" -}}
{{- $h := include "wstack.host" . | fromJson -}}
wstack/coworkers: {{ $h.coworkers | quote }}
wstack/lan: {{ $h.lan | quote }}
wstack/blind: {{ $h.blind | quote }}
{{- $logs := .root.Values.logs | default dict }}
{{- if and $logs.enabled (has $h.id ($logs.readers | default list)) }}
wstack/reads-logs: "true"
{{- end }}
{{- end }}

{{/* The agent pod's own fields: its priority, its user namespace (with docker), its runtime (with a GPU). */}}
{{- define "wstack.hostPod" -}}
{{- $h := include "wstack.host" . | fromJson -}}
priorityClassName: wstack-agent
{{- if $h.docker }}
# a user namespace of the pod's own: root in it (the docker daemon's) is nobody on the node
hostUsers: false
{{- end }}
{{- if $h.desktop }}
# agent-desktop asks the desktop's apps who they are by their process ids, so it has to see them
shareProcessNamespace: true
{{- end }}
{{- if $h.gpu }}{{ with ((.root.Values.devicePlugins | default dict).gpu | default dict).runtimeClassName }}
runtimeClassName: {{ . }}
{{- end }}{{ end }}
{{- end }}

{{/* The agent container's environment for its machine (list items, maybe none). */}}
{{- define "wstack.hostEnv" -}}
{{- $h := include "wstack.host" . | fromJson -}}
{{- if $h.docker }}
- name: DOCKER_HOST
  value: unix:///run/docker/docker.sock
{{- end }}
{{- if $h.desktop }}
# its desktop (parts/desktop): what agent-browser, agent-desktop and screen-relay find it by, and any
# program with a window
- name: XDG_RUNTIME_DIR
  value: /run/desktop/session
- name: DBUS_SESSION_BUS_ADDRESS
  value: unix:path=/run/desktop/session/bus
- name: WAYLAND_DISPLAY
  value: wayland-1
- name: AGENT_BROWSER_CONFIG
  value: /run/desktop/agent-browser.json
- name: SCREEN_RELAY_URL
  value: http://127.0.0.1:{{ .root.Values.desktop.port }}
{{- with include "wstack.desktopUrl" . }}
# open to the admins, so screen-relay asks for its token: here, for the agent and for its desk, which
# makes the links they come in by (parts/desk/desktop.ts)
- name: SCREEN_RELAY_TOKEN_FILE
  value: /run/desktop/state/screen-relay/default/token
- name: WSTACK_DESKTOP_URL
  value: {{ . | quote }}
{{- end }}
{{- end }}
{{- $env := merge (dict) (.agent.env | default dict) (.root.Values.env | default dict) -}}
{{- if and $h.gpu (not (hasKey $env "NVIDIA_DRIVER_CAPABILITIES")) }}
# everything the driver offers: compute, and graphics and video for rendering
- name: NVIDIA_DRIVER_CAPABILITIES
  value: all
{{- end }}
{{- end }}

{{/*
What a container of an agent's pod may use: a small request, so an agent reserves next to nothing,
and the agent's caps, if it has any. (dict "host" $h "devices" true) adds the agent's devices.
*/}}
{{- define "wstack.agentResources" -}}
{{- $h := .host -}}
resources:
  requests:
    cpu: 10m
    memory: 64Mi
  {{- if or $h.cpu $h.memory (and .devices (or $h.kvm $h.gpu)) }}
  limits:
    {{- with $h.cpu }}
    cpu: {{ . | quote }}
    {{- end }}
    {{- with $h.memory }}
    memory: {{ . | quote }}
    {{- end }}
    {{- if .devices }}
    {{- if $h.kvm }}
    # /dev/kvm, from the kvm device plugin (shared)
    devic.es/kvm: 1
    {{- end }}
    {{- if $h.gpu }}
    # a time slice of a GPU, from the NVIDIA device plugin
    nvidia.com/gpu: 1
    {{- end }}
    {{- end }}
  {{- end }}
{{- end }}

{{/* The agent container's ports and resources. */}}
{{- define "wstack.hostContainer" -}}
{{- $h := include "wstack.host" . | fromJson -}}
{{- with $h.ports }}
ports:
  {{- range . }}
  - containerPort: {{ .port }}
    protocol: {{ .protocol | default "TCP" }}
  {{- end }}
{{- end }}
{{ include "wstack.agentResources" (dict "host" $h "devices" true) }}
{{- end }}

{{/* The agent container's mounts for its machine (list items, maybe none). */}}
{{- define "wstack.hostMounts" -}}
{{- $h := include "wstack.host" . | fromJson -}}
{{- if $h.docker }}
# the docker daemon's socket (DOCKER_HOST)
- name: docker-socket
  mountPath: /run/docker
{{- end }}
{{- if $h.desktop }}
# the desktop's sockets
- name: desktop
  mountPath: /run/desktop
{{- end }}
{{- end }}

{{/*
The docker daemon beside the agent (a list item, maybe none): dockerd as root of the pod's user
namespace, which is an unprivileged uid on the node. Privileged means privileged over that
namespace only: the daemon makes namespaces, mounts and its own network in it. It starts as dockerd
itself, not the image's entrypoint, which wants a cgroup of its own a user namespace doesn't get,
and with a runc that leaves out each container's cgroup (docker.yaml): its containers have no
limits of their own, and the pod's hold for all of them. Rootless
docker can't run here at all: its newuidmap needs file capabilities, which a user namespace's
idmapped image doesn't carry. Its socket is in a folder only the two containers share, and belongs
to the agent's group (1500), so only the agent uses it.
*/}}
{{- define "wstack.dockerSidecar" -}}
{{- $h := include "wstack.host" . | fromJson -}}
{{- if $h.docker }}
- name: docker
  image: {{ .root.Values.dockerImage | quote }}
  imagePullPolicy: IfNotPresent
  # dockerd itself: no TCP port, only this socket
  command: [dockerd, --host=unix:///socket/docker.sock, --group=1500]
  # root of the pod's user namespace, which the pod's own user (1500, never root) would otherwise be
  securityContext:
    privileged: true
    runAsUser: 0
    runAsGroup: 0
    runAsNonRoot: false
  env:
    # runc without cgroup paths (docker.yaml) before the image's own
    - name: PATH
      value: /opt/wstack-docker:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  {{- include "wstack.agentResources" (dict "host" $h "devices" false) | nindent 2 }}
  volumeMounts:
    - name: docker-runc
      mountPath: /opt/wstack-docker
      readOnly: true
    - name: docker-socket
      mountPath: /socket
    # images and containers; they go with the pod
    - name: docker-data
      mountPath: /var/lib/docker
    # the agent's home and /shared at the same paths, so `docker run -v ~/work:/work` (or
    # -v /shared/x:/x) finds the agent's files
    - name: home
      mountPath: /home/claude
    - name: shared
      mountPath: /shared
{{- end }}
{{- end }}

{{/* Where the admins open an agent's desktop: desktop.publicUrl with its id in it (empty: nowhere). */}}
{{- define "wstack.desktopUrl" -}}
{{- (.root.Values.desktop | default dict).publicUrl | default "" | replace "{id}" .agent.id -}}
{{- end }}

{{/*
The desktop beside the agent (a list item, maybe none): parts/desktop's image, as the agent's own
user and as locked down as the agent. The two share the pod's network, so the browser's DevTools
and screen-relay are on localhost for the agent and for nobody else (with desktop.publicUrl,
screen-relay is also on the pod's address, behind its token: desktop.yaml); a folder for the sockets; and
the home, where the browser's profile and downloads are.
*/}}
{{- define "wstack.desktopSidecar" -}}
{{- $h := include "wstack.host" . | fromJson -}}
{{- if $h.desktop }}
{{- $desk := .root.Values.desktop }}
- name: desktop
  image: {{ include "wstack.image" (dict "root" .root "part" "desktop" "image" $desk.image) | quote }}
  imagePullPolicy: {{ include "wstack.pullPolicy" .root }}
  env:
    - name: WSTACK_DESKTOP_RESOLUTION
      value: {{ $h.desktopResolution | quote }}
    - name: WSTACK_DESKTOP_PORT
      value: {{ $desk.port | quote }}
    - name: WSTACK_DESKTOP_CDP_PORT
      value: {{ $desk.browserPort | quote }}
    {{- with include "wstack.desktopUrl" . }}
    - name: WSTACK_DESKTOP_URL
      value: {{ . | quote }}
    {{- end }}
  {{- include "wstack.agentResources" (dict "host" $h.desktopResources "devices" false) | nindent 2 }}
  volumeMounts:
    - name: desktop
      mountPath: /run/desktop
    # Chromium's shared memory: a container gets 64 MB, which big pages run out of
    - name: desktop-shm
      mountPath: /dev/shm
    - name: home
      mountPath: /home/claude
  securityContext:
    allowPrivilegeEscalation: false
    capabilities:
      drop: [ALL]
{{- end }}
{{- end }}

{{/* The volumes the machine's parts need (list items, maybe none). */}}
{{- define "wstack.hostVolumes" -}}
{{- $h := include "wstack.host" . | fromJson -}}
{{- if $h.docker }}
- name: docker-socket
  emptyDir: {}
- name: docker-data
  emptyDir: {}
- name: docker-runc
  configMap:
    name: docker-runc
    # 0755, written in decimal: YAML parsers differ on a leading 0
    defaultMode: 493
{{- end }}
{{- if $h.desktop }}
- name: desktop
  emptyDir: {}
- name: desktop-shm
  emptyDir:
    medium: Memory
    sizeLimit: 512Mi
{{- end }}
{{- end }}

{{/*
What one of the office's essential parts may use: requests equal to limits, so it is Guaranteed
(the last thing the node takes memory from): (dict "root" $ "part" "manager").
*/}}
{{- define "wstack.essential" -}}
{{- $size := index (.root.Values.essentials | default dict) .part | default dict -}}
resources:
  requests:
    cpu: {{ $size.cpu | quote }}
    memory: {{ $size.memory | quote }}
  limits:
    cpu: {{ $size.cpu | quote }}
    memory: {{ $size.memory | quote }}
{{- end }}

{{/*
A model service's way out (env list items): the egress proxy, which lets through
api.anthropic.com and nothing else, and no traffic Claude Code could do without. Its pod also
carries the label wstack/egress: anthropic (egress.yaml's rules pick it by that).
*/}}
{{- define "wstack.anthropicEgress" -}}
- name: HTTPS_PROXY
  value: http://egress-proxy.{{ .Release.Namespace }}.svc:3128
- name: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
  value: "1"
{{- end }}
