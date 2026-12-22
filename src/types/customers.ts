import type { Database } from './database';

export type Customer = Database['public']['Tables']['customers']['Row'];

export type CreateCustomerInput = {
  first_name?: string;
  last_name?: string;
  mobile_number?: string;
  default_country_code?: string;
  email?: string;
  sms_opt_in: boolean;
  internal_notes?: string;
};

export type UpdateCustomerInput = Partial<CreateCustomerInput>;

export interface CustomerImportResult {
  created: Customer[];
  skippedInvalid: number;
  skippedDuplicates: number;
  skippedExisting: number;
}
