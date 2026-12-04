-- THP Ghana Fleet: MySQL / MariaDB schema (same tables and columns as the Supabase Postgres database)
-- Text columns are LONGTEXT so base64 photos fit. Timestamps keep microseconds like Postgres.
CREATE TABLE IF NOT EXISTS audit_log (
  id INT AUTO_INCREMENT PRIMARY KEY,
  table_name VARCHAR(100) NOT NULL,
  record_id INT,
  action VARCHAR(50) NOT NULL,
  old_values LONGTEXT,
  new_values LONGTEXT,
  user_id INT,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS departments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  code VARCHAR(20),
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS driver_categories (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS drivers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  employee_number VARCHAR(50) UNIQUE,
  first_name VARCHAR(100) NOT NULL,
  last_name VARCHAR(100) NOT NULL,
  job_title VARCHAR(100),
  email VARCHAR(100),
  phone VARCHAR(50),
  department_id INT,
  licence_number VARCHAR(50),
  licence_expiry DATE,
  licence_state VARCHAR(50),
  health_ref VARCHAR(100),
  health_expiry DATE,
  hire_date DATE,
  hourly_wage DECIMAL(10,2) DEFAULT 0,
  is_active BOOLEAN DEFAULT TRUE,
  notes LONGTEXT,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  photo_url LONGTEXT,
  category_id INT,
  service_type VARCHAR(100)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS fuel_cards (
  id INT AUTO_INCREMENT PRIMARY KEY,
  card_number VARCHAR(100) NOT NULL UNIQUE,
  card_type VARCHAR(50) DEFAULT 'GO CARD',
  vehicle_id INT,
  driver_id INT,
  current_balance DECIMAL(12,2) DEFAULT 0,
  is_active BOOLEAN DEFAULT TRUE,
  notes LONGTEXT,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  balance_threshold DECIMAL(12,2) DEFAULT 500,
  initial_balance DECIMAL(12,2) DEFAULT 0
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS fuel_transactions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  transaction_date DATETIME(6) NOT NULL,
  transaction_type VARCHAR(20) DEFAULT 'purchase',
  vehicle_id INT,
  driver_id INT,
  fuel_card_id INT,
  transfer_to_card_id INT,
  fuel_type_id INT,
  vendor_id INT,
  project_id INT,
  location VARCHAR(200),
  trip_purpose LONGTEXT,
  odometer_start INT,
  odometer_end INT,
  litres DECIMAL(10,3),
  cost_per_litre DECIMAL(10,4),
  total_cost DECIMAL(12,2),
  invoice_number VARCHAR(100),
  reference LONGTEXT,
  is_full_tank BOOLEAN DEFAULT TRUE,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  created_by VARCHAR(100)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS fuel_types (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(50) NOT NULL,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS insurance_records (
  id INT AUTO_INCREMENT PRIMARY KEY,
  vehicle_id INT NOT NULL,
  vendor_id INT,
  project_id INT,
  policy_number VARCHAR(100),
  start_date DATE NOT NULL,
  expiry_date DATE NOT NULL,
  cost DECIMAL(12,2),
  notes LONGTEXT,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS maintenance_records (
  id INT AUTO_INCREMENT PRIMARY KEY,
  vehicle_id INT NOT NULL,
  maintenance_type_id INT,
  vendor_id INT,
  project_id INT,
  service_date DATE NOT NULL,
  odometer INT,
  description LONGTEXT NOT NULL,
  technician VARCHAR(100),
  labour_cost DECIMAL(12,2) DEFAULT 0,
  parts_cost DECIMAL(12,2) DEFAULT 0,
  total_cost DECIMAL(12,2) DEFAULT 0,
  invoice_number VARCHAR(100),
  next_due_date DATE,
  next_due_odometer INT,
  notes LONGTEXT,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS maintenance_types (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  interval_km INT,
  interval_days INT,
  reminder_days INT DEFAULT 14,
  is_active BOOLEAN DEFAULT TRUE
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS projects (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(50) NOT NULL UNIQUE,
  name VARCHAR(200) NOT NULL,
  description LONGTEXT,
  start_date DATE,
  end_date DATE,
  is_active BOOLEAN DEFAULT TRUE,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS reminder_settings (
  id INT AUTO_INCREMENT PRIMARY KEY,
  setting_key VARCHAR(100) NOT NULL UNIQUE,
  setting_value VARCHAR(200) NOT NULL,
  description LONGTEXT,
  updated_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS reminders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  vehicle_id INT,
  driver_id INT,
  reminder_type VARCHAR(50) NOT NULL,
  title VARCHAR(200) NOT NULL,
  due_date DATE,
  priority VARCHAR(20) DEFAULT 'medium',
  status VARCHAR(20) DEFAULT 'active',
  reference LONGTEXT,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  acknowledged_at DATETIME(6) NULL,
  resolved_at DATETIME(6) NULL
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS roadworthy_records (
  id INT AUTO_INCREMENT PRIMARY KEY,
  vehicle_id INT NOT NULL,
  vendor_id INT,
  project_id INT,
  certificate_number VARCHAR(100),
  issue_date DATE NOT NULL,
  expiry_date DATE NOT NULL,
  cost DECIMAL(12,2),
  notes LONGTEXT,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS service_types (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS trips (
  id INT AUTO_INCREMENT PRIMARY KEY,
  vehicle_id INT NOT NULL,
  driver_id INT,
  project_id INT,
  trip_date DATE NOT NULL,
  departure_time TIME,
  return_time TIME,
  origin VARCHAR(200),
  destination VARCHAR(200),
  purpose LONGTEXT NOT NULL,
  odometer_start INT,
  odometer_end INT,
  distance INT GENERATED ALWAYS AS (CASE WHEN odometer_end IS NOT NULL AND odometer_start IS NOT NULL THEN odometer_end - odometer_start ELSE NULL END) STORED,
  passengers INT DEFAULT 0,
  notes LONGTEXT,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(100) NOT NULL UNIQUE,
  email VARCHAR(100) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  first_name VARCHAR(100),
  last_name VARCHAR(100),
  role VARCHAR(50) DEFAULT 'viewer',
  is_active BOOLEAN DEFAULT TRUE,
  last_login DATETIME(6) NULL,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS vehicle_groups (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  description LONGTEXT,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS vehicle_types (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS vehicles (
  id INT AUTO_INCREMENT PRIMARY KEY,
  unit_number VARCHAR(50) NOT NULL UNIQUE,
  registration VARCHAR(50),
  vin VARCHAR(50),
  make VARCHAR(100),
  model VARCHAR(100),
  year INT,
  color VARCHAR(50),
  engine_number VARCHAR(100),
  vehicle_type_id INT,
  fuel_type_id INT,
  department_id INT,
  group_id INT,
  tank_capacity DECIMAL(8,2),
  current_odometer INT DEFAULT 0,
  purchase_date DATE,
  purchase_cost DECIMAL(12,2),
  purchase_vendor_id INT,
  insurance_policy VARCHAR(100),
  insurance_vendor_id INT,
  insurance_expiry DATE,
  insurance_cost DECIMAL(12,2),
  roadworthy_number VARCHAR(100),
  roadworthy_expiry DATE,
  roadworthy_cost DECIMAL(12,2),
  is_active BOOLEAN DEFAULT TRUE,
  notes LONGTEXT,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  photo_url LONGTEXT
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS vendors (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  contact_person VARCHAR(100),
  phone VARCHAR(50),
  email VARCHAR(100),
  address LONGTEXT,
  category VARCHAR(50),
  is_active BOOLEAN DEFAULT TRUE,
  notes LONGTEXT,
  created_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
