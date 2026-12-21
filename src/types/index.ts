export type PortLocation = 'PORT_KLANG' | 'JOHOR' | 'OTHER';

export type RegistrationType = 'COMPANY' | 'DRIVER' | 'TRAILER' | 'VEHICLE';

export type CompanyCategory = 'HAULIER' | 'FORWARDING';

export type SubmissionStatus = 'PENDING' | 'DONE' | 'REJECTED';
export type RejectionReason = 'ALREADY_REGISTERED_BOTH' | 'NORTHPORT_ADDED' | 'NO_LEDGER_CODE' | 'OTHER';

export interface PortConfig {
  id: string;
  location: PortLocation;
  display_name: string;
  code: string;
  backend_port_id: string;
  active: boolean;
  description?: string;
}

export interface DepotConfig {
  id: string;
  port_id: string;
  display_name: string;
  backend_depot_id: string;
  active: boolean;
}

export interface Company {
  id: string;
  registration_number: string; // Primary lookup (e.g. AAAAAA-2)
  registration_number_old?: string;
  registration_number_new?: string;
  name: string;
  short_name: string;
  company_type: string; // Raw input (e.g. "Forwarder", "Haulage", "Transporter")
  haulier_id?: string;
  forwarding_agent_id?: string;
  port_id?: string;
  depot_id?: string;
  assigned_port_ids?: string[];
  /** Comma-separated ledger codes, in the same order as assigned_port_ids. */
  ledger_codes?: string;
  assigned_depot_ids?: string[];
  block?: string;
  address1?: string;
  address2?: string;
  city?: string;
  state?: string;
  postcode?: string;
  country?: string;
  contact_name?: string;
  contact_email?: string;
  contact_designation?: string;
  contact_mobile?: string;
  office_phone?: string;
  fax?: string;
  /** Queue-managed when a COMPANY submission exists; otherwise administrator-confirmed. */
  registration_status?: SubmissionStatus;
  created_at: string;
  updated_at: string;
}

export interface DriverData {
  driving_license: string;
  name: string;
  mobile_no: string;
}

export interface TrailerData {
  registration_number: string;
  weight: string;
  trailer_type: string;
  bdm_weight: string;
}

export interface VehicleData {
  registration_number: string;
  weight: string;
  bgk_weight: string;
  head: string;
}

export type CompanyFormData = Omit<Company, 'id' | 'created_at' | 'updated_at'>;

export interface RegistrationSubmission {
  id: string;
  reference_no: string; // e.g. CMREG400000
  registration_type: RegistrationType;
  company_id: string; // Links to Company Master
  company_reg_no: string;
  company_name: string;
  company_type: string;
  port_location: PortLocation;
  port_id: string;
  depot_id?: string;
  status: SubmissionStatus;
  rejection_reason?: RejectionReason | null;
  rejection_detail?: string | null;
  submitted_at: string;
  updated_at?: string;
  submitted_by_name: string;
  submitted_by_email: string;
  submitted_by_mobile: string;
  notification_email?: string | null;
  reviewed_at?: string;
  exported_at?: string;
  export_filename?: string;
  cargomove_upload?: import('./registration-upload').RegistrationUploadSummary | null;
  admin_notes?: string;
  data: {
    company?: Partial<CompanyFormData>;
    driver?: DriverData;
    trailer?: TrailerData;
    vehicle?: VehicleData;
    drivers?: DriverData[];
    trailers?: TrailerData[];
    vehicles?: VehicleData[];
    consent?: {
      declaration_accepted: true;
      data_processing_accepted: true;
      accepted_at: string;
      notice_version: string;
    };
  };
}

export interface UserRegistration {
  id: string;
  username: string;
  email: string;
  password_hash: string;
  type: string;
  company_id: string;
  company_name: string;
  full_name: string;
  mobile_number: string;
  created_at: string;
}

export interface ExternalIdResolution {
  category: CompanyCategory;
  haulier_id: string;
  forwarding_agent_id: string;
  required_id_type: 'HAULIERID' | 'FORWARDING_AGENT_ID';
  has_required_id: boolean;
  active_id_value: string;
}

export interface GuidelineSection {
  id: string;
  heading: string;
  content: string;
  bullet_points?: string[];
}

export interface GuidelineContact {
  department: string;
  email: string;
  phone: string;
  operating_hours: string;
  office_location: string;
}

export interface GuidelineDownload {
  id: string;
  title: string;
  description: string;
  file_type: string;
  file_size: string;
}

export interface HaulierGuideline {
  title: string;
  subtitle: string;
  badge: string;
  notice_banner: string;
  last_updated: string;
  updated_by: string;
  sections: GuidelineSection[];
  contact_info: GuidelineContact;
  downloads: GuidelineDownload[];
}
