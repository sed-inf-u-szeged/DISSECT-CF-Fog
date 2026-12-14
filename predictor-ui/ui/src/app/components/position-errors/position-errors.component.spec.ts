import {PositionErrorsComponent} from './position-errors.component';
import {PositionErrorPoint} from '../../shared/position-errors';

describe('Position error inspection',()=>{
  function component():PositionErrorsComponent {
    const c=new PositionErrorsComponent();c.methods=['HoldPosition','LSTM'];c.time=180000;
    c.chartRows=[60000,120000,180000,240000].flatMap((target_ms,i)=>c.methods.map(model=>({
      model,model_version:model==='LSTM'?'v0001':'',origin_ms:target_ms-60000,target_ms,position_error_m:i*10+(model==='LSTM'?3:8)
    } as PositionErrorPoint)));
    c.comparisonRows=c.chartRows;c.ngOnChanges();return c;
  }
  it('shows exact errors at the nearest target without exposing unobserved targets',()=>{
    const c=component();
    c.inspectPointer({clientX:74,currentTarget:{getBoundingClientRect:()=>({left:0,width:100})}} as unknown as MouseEvent);
    expect(c.focus!.time).toBe(120000);expect(c.focus!.rows.map(r=>r.position_error_m)).toEqual([18,13]);
    c.inspectPointer({clientX:500,currentTarget:{getBoundingClientRect:()=>({left:0,width:100})}} as unknown as MouseEvent);
    expect(c.focus!.time).toBe(180000);expect(c.focus!.rows.every(r=>r.target_ms<=c.time)).toBeTrue();
  });
  it('inspects only visible curves while keeping comparison scores unchanged',()=>{
    const c=component(),before=c.view.stats;c.toggle('HoldPosition');c.focusTarget(0);
    expect(c.focus!.rows.map(r=>r.model)).toEqual(['LSTM']);expect(c.view.stats).toEqual(before);
    c.toggle('LSTM');c.focusTarget(0);expect(c.focus).toBeUndefined();
  });
  it('supports keyboard inspection, clamps at the end and restores expanded size',()=>{
    const c=component(),preventDefault=jasmine.createSpy('preventDefault');
    for(const key of ['Home','ArrowRight','End','ArrowRight'])c.inspectKey({key,preventDefault} as unknown as KeyboardEvent);
    expect(c.focus!.time).toBe(180000);expect(preventDefault).toHaveBeenCalledTimes(4);
    c.expanded=true;c.inspectKey({key:'Escape'} as KeyboardEvent);
    expect(c.focus).toBeUndefined();expect(c.expanded).toBeFalse();
  });
  it('clears inspection after a backwards seek and handles an empty chart',()=>{
    const c=component();c.focusTarget(2);c.time=60000;c.ngOnChanges();expect(c.focus).toBeUndefined();
    c.focusTarget(999);expect(c.focus!.time).toBe(60000);
    c.time=0;c.ngOnChanges();c.focusTarget(0);expect(c.focus).toBeUndefined();
  });
});
