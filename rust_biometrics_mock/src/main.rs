use std::io::Read;
use std::time::Duration;

#[derive(Debug, PartialEq, Clone, Copy)]
enum SystemState {
    Booting,
    AwaitingFingerPlacement,
    ProcessingTemplate,
    AccessGranted,
    AccessDenied,
}

struct BiometricEngine {
    state: SystemState,
}

impl BiometricEngine {
    fn new() -> Self {
        Self { state: SystemState::Booting }
    }

    fn update_state(&mut self, new_state: SystemState) {
        self.state = new_state;
        println!("[ENGINE STATE] ➔ {:?}", self.state);
    }

    /// Evaluates raw binary packet sequences sent from the UART hardware sensor
    fn handle_hardware_packet(&mut self, packet: &[u8]) {
        self.update_state(SystemState::ProcessingTemplate);

        // Standard R503/A608 module confirmation packet signature.
        // The 9th byte (index 9) is the confirmation code: 0x00 means matching print found!
        if packet.len() >= 10 && packet[0] == 0xEF && packet[1] == 0x01 {
            let confirmation_code = packet[9];
            
            match confirmation_code {
                0x00 => {
                    self.update_state(SystemState::AccessGranted);
                    self.trigger_physical_relay();
                }
                0x09 => {
                    self.update_state(SystemState::AccessDenied);
                    println!("[SECURITY] Mismatched finger. Print not found in hardware database.");
                }
                0x02 => {
                    println!("[SENSOR INFO] Sensor surface is empty or no finger detected.");
                    self.update_state(SystemState::AwaitingFingerPlacement);
                }
                _ => {
                    self.update_state(SystemState::AccessDenied);
                    println!("[ERROR] Sensor hardware error code: {:#04X}", confirmation_code);
                }
            }
        } else {
            println!("[BUS ERROR] Invalid packet header. Ignoring malformed data.");
            self.update_state(SystemState::AwaitingFingerPlacement);
        }
    }

    fn trigger_physical_relay(&self) {
        println!("🔥 [HARDWARE ACTION] Activating 5V Relay! Door strikes opened for 5 seconds.");
    }
}

fn main() {
    // On Ubuntu, your USB-to-Serial adapter will mount to one of these paths
// Change this line inside your src/main.rs main function
    let port_name = "/dev/pts/2"; 
    // Standard baud rate for R502/R503 biometric sensors is 57600
    let baud_rate = 57_600; 

    println!("--- Custom Biometric Firmware Initialized ---");
    let mut engine = BiometricEngine::new();

    // Attempt to open the physical USB serial connection port
    let mut port = match serialport::new(port_name, baud_rate)
        .timeout(Duration::from_millis(1000))
        .open() 
    {
        Ok(p) => {
            println!(" Successfully bound to hardware channel: {}", port_name);
            p
        }
        Err(e) => {
            eprintln!("❌ Failed to open serial port {}: {}", port_name, e);
            eprintln!("👉 Hint: Ensure your device is plugged in and you have run 'sudo chmod 666 {}'", port_name);
            return;
        }
    };

    engine.update_state(SystemState::AwaitingFingerPlacement);
    println!("Scanning hardware bus for finger placement inputs...");

    let mut serial_buf: Vec<u8> = vec![0; 32];
    loop {
        // Read data directly off the raw serial circuit wire
        match port.read(serial_buf.as_mut_slice()) {
            Ok(bytes_read) if bytes_read > 0 => {
                let incoming_data = &serial_buf[..bytes_read];
                engine.handle_hardware_packet(incoming_data);
            }
            Ok(_) => {} // No data read during this cycle timeout window
            Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut => {} // Standard step timeout loop
            Err(e) => eprintln!("[HARDWARE CRITICAL ERROR] Data bus read failure: {}", e),
        }
    }
}
