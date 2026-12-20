export enum UserRole {
  PATIENT = 'PATIENT',
  HOSPITAL = 'HOSPITAL',
  ADMIN = 'ADMIN'
}

export type RecordCategory = 'Lab Result' | 'Imaging' | 'Prescription' | 'Clinical Note' | 'Vaccination';

export const RECORD_CATEGORIES: RecordCategory[] = [
  'Lab Result',
  'Imaging',
  'Prescription',
  'Clinical Note',
  'Vaccination',
];

export interface UserProfile {
  id: string;
  email: string;
  full_name: string;
  role: UserRole;
  qr_identifier: string;
  drive_folder_id?: string | null;
  is_verified: boolean;
  created_at?: string;
}

export interface PatientSummary {
  id: string;
  full_name: string;
  qr_identifier: string;
}

export interface HospitalRegistryEntry {
  email: string;
  hospital_name: string;
  created_at: string;
  created_by?: string | null;
}

export interface MedicalRecord {
  id: string;
  patient_id: string;
  title: string;
  category: RecordCategory;
  drive_file_id: string;
  file_extension: string;
  mime_type: string;
  created_at: string;
  summary?: string | null;
  storage_provider: 'GOOGLE_DRIVE' | 'SUPABASE';
  is_encrypted?: boolean;
  uploaded_by?: string | null;
}

export interface AccessLog {
  id: string;
  hospital_id: string | null;
  patient_id: string;
  hospital_name: string;
  grant_method?: 'QR_TOKEN' | 'ADMIN';
  accessed_at: string;
  revoked_at?: string | null;
}

export interface AdminStats {
  active_hospitals: number;
  pending_hospitals: number;
  patients: number;
  unclaimed: number;
  logs: number;
  reports: number;
}

export interface QrTokenResult {
  token: string;
  expires_at: string;
}

export interface ResolvedSessionResult {
  session_id: string;
  accessed_at: string;
  patient: PatientSummary;
}

export interface ConciergeResponse {
  text: string;
  model?: string;
  sources?: { title: string; uri: string }[];
  error?: boolean;
}
