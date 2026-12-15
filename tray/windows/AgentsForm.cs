using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Windows.Forms;

namespace AgentMux.Tray
{
    internal sealed class Choice
    {
        public string Value;
        public string Name;
        public Choice(string value, string name) { Value = value; Name = string.IsNullOrWhiteSpace(name) ? value : name; }
        public override string ToString() => Name ?? "";

        public static List<Choice> FromCatalog(object catalog, string slot) =>
            J.List(catalog, slot).Select(c => new Choice(J.Str(c, "value"), J.Str(c, "name"))).Where(c => c.Value != null).ToList();

        /// <summary>The thought levels a model offers: its own list when the catalog knows it (an empty
        /// list for a model without any). Without one, null for AGY (its levels differ per model, so the
        /// union would mislead), else every level the agent offers.</summary>
        public static List<Choice> LevelsFor(object catalog, string model, string kind)
        {
            var all = FromCatalog(catalog, "thoughtLevels");
            if (model != null && J.Get(catalog, "modelThoughtLevels", model) is System.Collections.IList own)
                all = own.OfType<string>().Select(v => all.FirstOrDefault(c => c.Value == v) ?? new Choice(v, v)).ToList();
            else if (kind == "antigravity") return null;
            return all.Select(c => c.Value == "xhigh" ? new Choice(c.Value, "XHigh") : c).ToList();
        }
    }

    internal sealed class AgentsForm : Form
    {
        private readonly TrayContext _tray;
        private readonly ListBox _agents = new ListBox { BorderStyle=BorderStyle.None, IntegralHeight=false };
        private readonly Label _heading = new Label(), _state = new Label(), _notes = new Label(), _status = new Label();
        private readonly CheckBox _enabled = new CheckBox { Text="Enabled" };
        private readonly ComboBox _models = new ComboBox(), _levels = new ComboBox();
        private readonly Button _check = new Button(), _save = new Button(), _action = new Button(), _details = new Button(), _accounts = new Button();
        private readonly Label _effort = new Label { Text="Effort" };
        private readonly OrchestratorRow _planner = new OrchestratorRow("Planner"), _executor = new OrchestratorRow("Executor");
        private readonly Rectangle _notesFull, _notesShort;
        private bool OrchestratorSelected => Kind=="antigravity" && Orchestrator.Is((_models.SelectedItem as Choice)?.Value);
        internal const string AgentDefault="Agent default", NotSupported="Not supported", UnknownLevels="Unknown — re-check models";
        private string Kind => TrayModel.Kinds[_agents.SelectedIndex];
        private Dictionary<string,object> Agent => TrayModel.Agent(_tray.Snapshot,Kind);
        private Dictionary<string,object> Provider => TrayModel.Provider(_tray.Snapshot,Kind);
        private Dictionary<string,object> _catalog, _alert;
        private bool _busy, _loading;
        private string _error, _modelNote;

        public AgentsForm(TrayContext tray, string kind)
        {
            _tray=tray;
            Text="Agents — AgentMux";
            Icon=TrayIcons.App;
            StartPosition=FormStartPosition.CenterScreen;
            Font=new Font("Segoe UI",10);
            BackColor=Color.White;
            ForeColor=Color.FromArgb(24,35,53);
            AutoScaleMode=AutoScaleMode.None;
            int P(int n) => (int)Math.Round(n * DeviceDpi / 96.0);
            ClientSize=new Size(P(646),P(398));
            FormBorderStyle=FormBorderStyle.FixedDialog;
            MaximizeBox=false;
            KeyPreview=true;
            KeyDown+=(s,e)=>{if(e.KeyCode==Keys.Escape) Close();};
            SuspendLayout();
            void Place(Control c,int x,int y,int w,int h)
            {
                c.SetBounds(P(x),P(y),P(w),P(h));
                if(c is Label label){ label.AutoEllipsis=true; label.UseMnemonic=false; label.TextAlign=ContentAlignment.MiddleLeft; }
                if(c is Button button){
                    button.FlatStyle=FlatStyle.Flat;
                    button.FlatAppearance.BorderSize=0;
                    button.BackColor=Color.FromArgb(232,240,252);
                    button.ForeColor=Color.FromArgb(25,85,178);
                    button.Cursor=Cursors.Hand;
                }
                Controls.Add(c);
            }
            _agents.BackColor=Color.FromArgb(242,245,249);
            _agents.Font=new Font(Font,FontStyle.Bold);
            _agents.DrawMode=DrawMode.OwnerDrawFixed;
            _agents.ItemHeight=P(46);
            _agents.DrawItem+=(s,e)=>{
                if(e.Index<0)return;
                bool selected=(e.State & DrawItemState.Selected)!=0;
                using(var brush=new SolidBrush(selected?Color.FromArgb(215,229,252):_agents.BackColor))
                    e.Graphics.FillRectangle(brush,e.Bounds);
                var bounds=e.Bounds;
                bounds.X+=_agents.ItemHeight/3;
                TextRenderer.DrawText(e.Graphics,_agents.Items[e.Index].ToString(),e.Font,bounds,
                    selected?Color.FromArgb(25,85,178):ForeColor,TextFormatFlags.VerticalCenter|TextFormatFlags.Left);
            };
            foreach(var k in TrayModel.Kinds)_agents.Items.Add(TrayModel.ShortLabel(k));
            Place(_agents,0,0,159,398);
            _heading.Font=new Font("Segoe UI",15,FontStyle.Bold);
            Place(_heading,185,15,285,38);
            Place(_enabled,518,20,110,31);
            Place(_state,187,58,301,46);
            Place(_action,492,60,128,36);
            Place(new Label{Text="Default model"},187,122,127,32);
            Place(_effort,187,167,127,32);
            int rowY=167;
            foreach(var row in new[]{_planner,_executor})
            {
                Place(row.Label,187,rowY,127,32);
                Place(row.Model,314,rowY+3,190,30);
                Place(row.Level,512,rowY+3,108,30);
                row.Model.DropDownWidth=P(306);
                row.Changed+=()=>{if(!_loading)Sync();};
                rowY+=40;
            }
            foreach(var box in new[]{_models,_levels}) {box.DropDownStyle=ComboBoxStyle.DropDownList; box.DropDownWidth=P(440);}
            _models.AccessibleName="Default model";
            _levels.AccessibleName="Effort";
            Place(_models,314,125,306,30);
            Place(_levels,314,170,306,30);
            _notes.ForeColor=Color.FromArgb(84,101,121);
            Place(_notes,187,209,433,60);
            _notesFull=_notes.Bounds;
            _notesShort=new Rectangle(P(187),P(245),P(433),P(27));
            _details.Text="Details";
            Place(_details,535,279,85,30);
            Place(_status,187,273,340,44);
            _check.Text="Re-check models";
            Place(_check,187,337,163,36);
            _accounts.Text="Accounts…";
            _accounts.Font=new Font(Font,FontStyle.Bold);
            Place(_accounts,360,337,130,36);
            Place(_save,500,337,120,36);
            _save.BackColor=Color.FromArgb(25,85,178);
            _save.ForeColor=Color.White;
            _agents.SelectedIndexChanged+=(s,e)=>ShowKind();
            _models.SelectedIndexChanged+=(s,e)=>{if(!_loading){FillLevels(null); Sync();}};
            _enabled.Click+=async(s,e)=>await Execute(_enabled.Checked?"enable":"disable");
            _check.Click+=async(s,e)=>await Execute(Agent==null?"probe":"refresh");
            _save.Click+=async(s,e)=>await Execute(Agent==null?"register":"set-default");
            _action.Click+=async(s,e)=>{if(_alert!=null)await _tray.Act(_alert);};
            _accounts.Click+=async(s,e)=>await OpenAccounts();
            _details.Click+=(s,e)=>_tray.Details("Agents",_error);
            SelectKind(kind);
            ResumeLayout(true);
        }

        public void SelectKind(string kind)
        {
            if(!_busy)_agents.SelectedIndex=Math.Max(0,Array.IndexOf(TrayModel.Kinds,kind));
        }

        // Smoke coverage is read-only. Switching providers and models must use the cached snapshot.
        public void CheckSelections(System.Text.StringBuilder report)
        {
            foreach(var kind in TrayModel.Kinds)
            {
                SelectKind(kind);
                if(Kind!=kind || _save.Text!=(Agent==null?"Register":"Save")) throw new InvalidOperationException("Wrong agent");
                var live=Choice.FromCatalog(_catalog,"models").Select(m=>m.Value).ToList();
                if(kind=="antigravity" && _models.Items.Cast<Choice>().Count(m=>Orchestrator.Is(m.Value))!=(live.Any(Orchestrator.Is)?1:0))
                    throw new InvalidOperationException("Wrong orchestrator entry");
                for(int i=0;i<_models.Items.Count;i++)
                {
                    _models.SelectedIndex=i;
                    var model=(Choice)_models.Items[i];
                    if(OrchestratorSelected)
                    {
                        _planner.Check(J.Str(Agent,"defaults","orchestrator","planner"));
                        _executor.Check(J.Str(Agent,"defaults","orchestrator","executor"));
                        if(_planner.Model.Items.Cast<Choice>().Any(m=>!live.Contains(Orchestrator.IdFor(m.Value))))
                            throw new InvalidOperationException("Wrong planner options");
                        if(_save.Enabled && (_planner.Value==null || _executor.Value==null)) throw new InvalidOperationException("Incomplete orchestrator can be saved");
                        continue;
                    }
                    var own=J.Get(_catalog,"modelThoughtLevels",model.Value) as System.Collections.IList;
                    bool agy=kind=="antigravity";
                    var expected=own!=null?own.OfType<string>().ToList():agy?new List<string>():
                        Choice.FromCatalog(_catalog,"thoughtLevels").Select(l=>l.Value).ToList();
                    var shown=_levels.Items.Cast<Choice>().ToList();
                    if(!shown.Skip(1).Select(l=>l.Value).SequenceEqual(expected))
                        throw new InvalidOperationException("Wrong effort options");
                    var first=!agy||expected.Count>0?AgentDefault:own!=null?NotSupported:UnknownLevels;
                    if(shown[0].Value!=null || shown[0].Name!=first) throw new InvalidOperationException("Wrong effort hint");
                    if(shown.Any(l=>l.Value=="xhigh" && l.Name!="XHigh")) throw new InvalidOperationException("Wrong effort label");
                    if(expected.Count==0 && _levels.Enabled) throw new InvalidOperationException("Effort enabled without options");
                }
                report.AppendLine("agent "+kind+" "+_save.Text+" models="+_models.Items.Count);
            }
        }

        private void ShowKind()
        {
            _heading.Text=TrayModel.KindLabel(Kind);
            _enabled.Checked=J.Bool(Agent,"enabled");
            var installed=J.Bool(Provider,"installed");
            _state.Text=!installed?"Not installed":(J.Str(Provider,"version")??"Installed")+"   ·   "+
                (J.Bool(Provider,"loginRequired")?"Sign-in required":Agent==null?"Not registered":!_enabled.Checked?"Off":J.Bool(Provider,"available")?"Ready":"Unavailable");
            _alert=_tray.Alerts.FirstOrDefault(a=>J.Str(a,"agent")==Kind &&
                (J.Str(a,"action","kind")=="command" || J.Str(a,"action","kind")=="agentmux"));
            _action.Visible=_alert!=null;
            _action.Text=J.Str(_alert,"action","label");
            _modelNote=!installed ? J.Str(Provider,"installHint")??"Install the provider CLI, then refresh." :
                J.Str(Agent,"notice","message")??(Agent==null?"Load models to register this agent.":"Defaults apply to new sessions.");
            _check.Text=Agent==null?"Load models":"Re-check models";
            _save.Text=Agent==null?"Register":"Save";
            _error=null;
            _status.Text="";
            LoadCatalog(J.Obj(Agent,"catalog"));
        }

        private void LoadCatalog(Dictionary<string,object> catalog)
        {
            _catalog=catalog;
            _loading=true;
            _models.Items.Clear();
            string model=J.Str(Agent,"defaults","model")??J.Str(catalog,"current","model");
            bool agy=Kind=="antigravity", listed=false;
            foreach(var choice in Choice.FromCatalog(catalog,"models"))
            {
                bool orchestrator=agy && Orchestrator.Is(choice.Value);
                if(orchestrator && listed)continue; // One entry; the planner picks the actual model id.
                listed|=orchestrator;
                int i=_models.Items.Add(orchestrator?new Choice(Orchestrator.Id,"Orchestrator"):choice);
                if(orchestrator?Orchestrator.Is(model):choice.Value==model)_models.SelectedIndex=i;
            }
            _planner.Load(catalog,Orchestrator.Planners(catalog),J.Str(Agent,"defaults","orchestrator","planner"),m=>Orchestrator.IdFor(m.Value)==model);
            _executor.Load(catalog,Orchestrator.Executors(catalog),J.Str(Agent,"defaults","orchestrator","executor"),m=>false);
            if(_models.SelectedIndex<0 && Agent==null && _models.Items.Count>0)_models.SelectedIndex=0;
            FillLevels(J.Str(Agent,"defaults","thoughtLevel"));
            _loading=false;
            Sync();
        }

        private void FillLevels(string value)
        {
            _levels.Items.Clear();
            var model=_models.SelectedItem as Choice;
            var levels=model==null?new List<Choice>():Choice.LevelsFor(_catalog,model.Value,Kind);
            _levels.Items.Add(new Choice(null,levels==null?UnknownLevels:
                model!=null && Kind=="antigravity" && levels.Count==0?NotSupported:AgentDefault));
            _levels.SelectedIndex=0;
            if(levels==null)return;
            foreach(var level in levels)
            {
                int index=_levels.Items.Add(level);
                if(level.Value==value)_levels.SelectedIndex=index;
            }
        }

        private void Sync()
        {
            bool ready=!_busy && J.Bool(Provider,"installed");
            _agents.Enabled=!_busy;
            _enabled.Visible=Agent!=null;
            _enabled.Enabled=!_busy;
            _action.Enabled=!_busy;
            _models.Enabled=ready && _models.Items.Count>0;
            _levels.Enabled=ready && _levels.Items.Count>1;
            bool orchestrator=OrchestratorSelected;
            _effort.Visible=_levels.Visible=!orchestrator;
            _planner.Sync(orchestrator,ready);
            _executor.Sync(orchestrator,ready);
            _notes.Bounds=orchestrator?_notesShort:_notesFull;
            _notes.Text=orchestrator?"Each role has its own model and effort.":_modelNote;
            _check.Enabled=ready;
            _accounts.Enabled=ready;
            _save.Enabled=ready && _models.SelectedIndex>=0 && (orchestrator
                ? _planner.Value!=null && _executor.Value!=null
                : (_levels.SelectedItem as Choice)?.Name!=UnknownLevels);
            _details.Visible=_error!=null;
        }

        private async System.Threading.Tasks.Task OpenAccounts()
        {
            if(_busy || _tray.IsExiting)return;
            bool changed;
            _busy=true; // The tray must not switch agents behind the dialog.
            try
            {
                using(var form=new AccountsForm(_tray,Kind)) { form.ShowDialog(this); changed=form.Changed; }
            }
            finally { _busy=false; }
            if(changed)await AccountChanged();
        }

        /// <summary>Another login has its own models, plan usage and Claude status line state: read them all again.</summary>
        public async System.Threading.Tasks.Task AccountChanged()
        {
            if(!IsDisposed)await Execute(Agent==null?"probe":"refresh");
            await _tray.RefreshAsync(true);
        }

        private async System.Threading.Tasks.Task Execute(string action)
        {
            if(_busy || _tray.IsExiting)return;
            var args=new List<string>{"agents",action,Kind};
            if(action=="register" || action=="set-default")
            {
                if(!(_models.SelectedItem is Choice model))return;
                bool orchestrator=OrchestratorSelected;
                if(orchestrator && (_planner.Value==null || _executor.Value==null))return;
                args.AddRange(new[]{"--model",orchestrator?Orchestrator.IdFor(_planner.SelectedModel.Value):model.Value});
                if(orchestrator)
                    args.AddRange(new[]{"--orchestrator",new System.Web.Script.Serialization.JavaScriptSerializer().Serialize(
                        new Dictionary<string,string>{{"planner",_planner.Value},{"executor",_executor.Value}})});
                if(!orchestrator && _levels.SelectedItem is Choice level && level.Value!=null) args.AddRange(new[]{"--effort",level.Value});
                else if(action=="set-default") args.Add("--clear-effort");
            }
            args.Add("--json");
            _error=null;
            _busy=true;
            _status.ForeColor=Color.DimGray;
            _status.Text="Working…";
            Sync();
            try
            {
                var result=await _tray.Cli.RunAsync(TimeSpan.FromSeconds(120),args.ToArray());
                if(_tray.IsExiting || IsDisposed)return;
                if(!result.Ok)throw new InvalidOperationException(DialogHost.FormatCliError(result));
                if(action=="probe") LoadCatalog(J.Obj(result.Json,"catalog"));
                else
                {
                    await _tray.RefreshAsync();
                    if(_tray.IsExiting || IsDisposed)return;
                    if(_tray.LastError!=null)throw new InvalidOperationException(_tray.LastError);
                    ShowKind();
                }
                _status.ForeColor=Color.SeaGreen;
                _status.Text=action=="probe"||action=="refresh"?"Model list updated.":"Saved.";
            }
            catch(Exception error)
            {
                if(IsDisposed)return;
                _enabled.Checked=J.Bool(Agent,"enabled");
                _error=error.Message;
                _status.ForeColor=Color.Firebrick;
                _status.Text=J.Clip(_error.Split('\n')[0],80);
            }
            finally { _busy=false; if(!IsDisposed)Sync(); }
        }
    }
}
