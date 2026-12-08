export interface AutomationVariable {
  name: string;
  label: string;
  type: string;
}

export interface CustomWebhook {
  name: string;
  url: string;
}

export interface Automation {
  id: string;
  name: string;
  description: string | null;
  display_order: number | null;
  webhook_generic: string | null;
  webhook_feegow: string | null;
  webhook_medx: string | null;
  webhook_method: "GET" | "POST" | "PUT";
  custom_webhooks: CustomWebhook[] | null;
  variables: AutomationVariable[] | null;
  is_scheduled: boolean | null;
  schedule_days: number[] | null;
  schedule_time: string[] | string | null;
  schedule_enabled: boolean | null;
  last_execution: string | null;
}

export interface Prontuario {
  id: string;
  name: string;
  is_visible: boolean;
  display_order: number;
}

export interface UserConfig {
  conta_id: string;
  user_id: string | null;
  prontuario_type: string | null;
  api_token: string | null;
  crm_api_token: string | null;
  amplimed_identifier: string | null;
  active_automations: string[] | null;
  automation_variables: Record<string, Record<string, string>> | null;
}

export const WEEK_DAYS = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
