export interface RouterDeviceOnline {
  ID: number;
  hostIP: string;
  hostMAC: string;
  hostName: string;
  hostRemark: string;
  hostUploadSpeed: number;
  hostDownloadSpeed: number;
  hostConnectCount: number;
  hostDownloadSum: number;
  /** Tenda W30E: 2=wired, 3=2.4GHz WiFi, 4=5GHz WiFi. */
  hostConnectType: number;
  hostUploadLimit: number;
  hostDownloadLimit: number;
  onlineTime: number;
  hostAuthType: string;
  authUserName: string;
  hostOnlineStatus: 1;
}

export interface RouterDeviceOffline {
  ID: number;
  hostIP: string;
  hostMAC: string;
  hostName: string;
  hostRemark: string;
  hostDownloadSum: number;
  hostUploadLimit: number;
  hostDownloadLimit: number;
  hostOffLineTime: string;
  hostOnlineStatus: 0;
}

export type RouterDevice = RouterDeviceOnline | RouterDeviceOffline;

export interface RouterSystemStatus {
  runTime: string;
  onlineHostCount: number;
  onlineAPCount: number;
}

export interface Device {
  mac: string;
  router_id: number | null;
  hostname: string | null;
  router_remark: string | null;
  custom_label: string | null;
  vendor: string | null;
  category: string | null;
  first_seen: number;
  last_seen: number;
  is_new: 0 | 1;
  notes: string | null;
  created_at: number;
  updated_at: number;
}

export interface SampleRaw {
  mac: string;
  ts: number;
  ip: string | null;
  online: 0 | 1;
  up_speed_bps: number;
  down_speed_bps: number;
  down_sum_kb: number;
  sessions: number | null;
  online_seconds: number | null;
  connect_type: number | null;
  connection_kind: 'wired' | 'wifi' | 'unknown' | null;
  wifi_band: '2.4GHz' | '5GHz' | 'wifi' | null;
  wifi_rssi_dbm: number | null;
  wifi_signal_percent: number | null;
  wifi_distance_m: number | null;
  wifi_distance_source: 'rssi-log-distance' | 'signal-percent-proxy' | null;
}

export interface TrafficBucket {
  mac: string;
  bucket_ts: number;
  bytes_down: number;
  bytes_up: number;
  avg_down_bps?: number | null;
  avg_up_bps?: number | null;
  peak_down_bps?: number | null;
  peak_up_bps?: number | null;
  active_sec: number;
}

export interface RouterStateRow {
  ts: number;
  uptime_sec: number;
  is_reboot: 0 | 1;
  online_count: number | null;
}

export interface Outage {
  started_at: number;
  ended_at: number | null;
  reason: 'unreachable' | 'auth_fail' | 'router_reboot';
  notes: string | null;
}

export type AlertKind = 'new_device' | 'outage' | 'reboot' | 'wan_ip_changed';

export interface Alert {
  id: number;
  kind: AlertKind;
  mac: string | null;
  payload: string | null;
  created_at: number;
  dismissed_at: number | null;
}

export type IpcMessage =
  | { type: 'samples-updated'; ts: number; deviceCount: number }
  | { type: 'alert'; alert: Alert }
  | { type: 'outage-open'; outage: Outage }
  | { type: 'outage-close'; outage: Outage }
  | { type: 'router-state'; state: RouterStateRow };

export interface RouterWanPortState {
  wanId: number;
  wanName: string;
  status: string;
  wanType: string | null;
  wanIp: string | null;
  wanGateway: string | null;
  upFluxBps: number;
  downFluxBps: number;
  publicIp?: string | null;
  publicIpCheckedAt?: number | null;
  publicIpChangedAt?: number | null;
  ddnsFqdn?: string | null;
  ddnsSyncedIp?: string | null;
  ddnsSyncedAt?: number | null;
  ddnsLastError?: string | null;
}

export interface RouterPortMappingRule {
  id: number;
  /** 1-based WAN ID (`1` = WAN1, `2` = WAN2, `3` = WAN3, ...). */
  wanId: number;
  serverIp: string;
  internalPort: number;
  externalPort: number;
  /** Tenda W30E: `0` = TCP+UDP, `1` = TCP, `2` = UDP. */
  protocol: number;
  enabled: boolean;
}

export interface SshExternalAccessState {
  enabled: boolean;
  targetIp: string;
  externalPort: number;
  sshUser: string;
  wan1Active: boolean;
  wan2Active: boolean;
  wan2InternalPort: number | null;
  activeWans?: number[];
  wanInternalPorts?: Record<number, number>;
  dmzDisabled: boolean;
}

export interface RouterWanIpBinding {
  ip: string;
  wanPort: string;
  ruleId: number;
  ruleEnabled: boolean;
  ipGroupId: number | null;
  ipGroupName: string;
  startIp: string;
  endIp: string;
  inheritedFromRange: boolean;
}

export interface RouterQosDeviceLimit {
  mac: string;
  routerId: number;
  ip: string | null;
  routerRemark: string | null;
  online: 0 | 1;
  /** Integer KB/s (`0` = unlimited, max `128000`). */
  downloadLimitKBs: number;
  /** Integer KB/s (`0` = unlimited, max `128000`). */
  uploadLimitKBs: number;
}

export interface RouterTrafficControlState {
  qosPolicy: number;
  wanRoutePolicyType: string;
  wanPorts: RouterWanPortState[];
  qosDevices: RouterQosDeviceLimit[];
  wanBindings: RouterWanIpBinding[];
}

export interface NewDeviceAutoQosConfig {
  enabled: boolean;
  autoReserve: boolean;
  downloadLimitKBs: number;
  uploadLimitKBs: number;
}
