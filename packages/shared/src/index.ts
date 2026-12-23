export type Role = 'admin' | 'manager' | 'attendant' | 'technician' | 'customer';

export interface HealthStatus {
  status: 'ok';
  service: string;
  timestamp: string;
}
