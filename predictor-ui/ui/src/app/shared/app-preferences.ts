const PYTHON_KEY='dissect-fog.pythonExecutable';
export function pythonPreference():string {
  try{return typeof localStorage==='undefined'?'':localStorage.getItem(PYTHON_KEY)??'';}catch{return '';}
}
export function savePythonPreference(value:string):void {
  if(value.trim())localStorage.setItem(PYTHON_KEY,value.trim());else localStorage.removeItem(PYTHON_KEY);
}
