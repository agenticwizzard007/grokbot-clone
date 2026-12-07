import { useStore } from '../../store';
import { useConfigUI } from '../../configStore';
import '../../styles/computers.css';
export function ComputerTargetCue() {
  const computer = useStore(s => s.computer);
  if (!computer) return null;
  const mac = computer.executionTarget === 'mac' || (!computer.executionTarget && computer.desktop && computer.device?.platform.startsWith('darwin'));
  return <button type="button" className="computers-target-cue link-btn" onClick={() => useConfigUI.getState().openAppSettings('computers')}>{mac ? 'On your Mac' : computer.provider === 'cloudvm' || computer.executionTarget === 'cloud' ? 'On your cloud computer' : 'On your computer'}</button>;
}
